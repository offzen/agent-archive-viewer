/**
 * Unified Zero-Build SPA controller for Agent Archive Viewer v0.3.
 * Strict CSP-compliant (zero inline script execution).
 * Supports multi-source browsing, cross-source search, local SQLite FTS5,
 * date-range filters, local bookmarks, session outline & in-session find,
 * hot config reload, keyboard shortcuts, quick file opener, split drawer,
 * optional MCP Search Add-on onboarding, and 3-Way Hybrid RRF inspector.
 */
(function (global) {
  'use strict';

  const t = (k, v) => global.AppI18n.t(k, v);
  const esc = s => global.ViewerKit.esc(s);
  const BOOKMARKS_KEY = 'aav_bookmarks_v1';

  const state = {
    health: null,
    sources: [],
    activeSource: '', // sourceId | '__all__' | '__starred__' | '__mcp__' | '__addon__'
    group: '',
    q: '',
    role: '',
    regex: false,
    datePreset: '',
    since: '',
    until: '',
    selectedId: null,
    selectedSource: null,
    lastSession: null,
    mcpHits: [],
    mcpTrace: null,
    showOutline: false,
    showInFind: false,
    inFindHits: [],
    inFindIdx: -1,
    bookmarks: [],
    viewingHelp: null, // null | 'manual' | 'readme'
    prevSessionRef: null,
  };

  let fileBrowser = null;
  let filesInitialized = false;
  let listReqSeq = 0;
  let mainViewReqSeq = 0;
  let groupReqSeq = 0;
  let healthReqSeq = 0;

  const $ = id => document.getElementById(id);

  function prefersReducedMotion() {
    try {
      return Boolean(global.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
    } catch {
      return false;
    }
  }

  function smoothScrollBehavior() {
    return prefersReducedMotion() ? 'auto' : 'smooth';
  }

  function bindKeyboardActivate(container, selector) {
    if (!container || typeof container.addEventListener !== 'function') return;
    container.addEventListener('keydown', ev => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      const target = ev.target?.closest?.(selector);
      if (!target) return;
      ev.preventDefault();
      target.click();
    });
  }

  /* ---------------- Local Bookmarks ---------------- */

  function loadBookmarks() {
    try {
      const raw = JSON.parse(localStorage.getItem(BOOKMARKS_KEY) || '[]');
      state.bookmarks = Array.isArray(raw) ? raw.filter(b => b && b.source && b.id) : [];
    } catch {
      state.bookmarks = [];
    }
  }

  function saveBookmarks() {
    try {
      localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(state.bookmarks));
    } catch {}
  }

  function isStarred(source, id) {
    return state.bookmarks.some(b => b.source === source && b.id === id);
  }

  function toggleStar(detail) {
    if (!detail || !detail.source || !detail.id) return;
    const idx = state.bookmarks.findIndex(b => b.source === detail.source && b.id === detail.id);
    if (idx >= 0) {
      state.bookmarks.splice(idx, 1);
    } else {
      state.bookmarks.unshift({
        source: detail.source,
        id: detail.id,
        title: detail.title || detail.id,
        group: detail.group || '',
        updatedAt: detail.updatedAt || '',
        savedAt: new Date().toISOString(),
      });
    }
    saveBookmarks();
    updateStarButton();
    renderSourceBar();
    if (state.activeSource === '__starred__') renderStarredList();
  }

  function updateStarButton() {
    const btn = $('btnStar');
    const d = state.lastSession;
    if (!d) {
      btn.classList.add('vk-hidden');
      return;
    }
    btn.classList.remove('vk-hidden');
    const starred = isStarred(d.source, d.id);
    btn.classList.toggle('starred', starred);
    btn.textContent = starred ? t('starRemove') : t('starAdd');
  }

  /* ---------------- Date Range Helpers ---------------- */

  function fmtDateLocal(dt) {
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const d = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function getActiveDateBounds() {
    const preset = state.datePreset;
    if (!preset) return { since: '', until: '' };
    const now = new Date();
    if (preset === 'today') {
      return { since: fmtDateLocal(now), until: '' };
    }
    if (preset === '7d') {
      const d = new Date(now.getTime() - 6 * 86400000);
      return { since: fmtDateLocal(d), until: '' };
    }
    if (preset === '30d') {
      const d = new Date(now.getTime() - 29 * 86400000);
      return { since: fmtDateLocal(d), until: '' };
    }
    if (preset === 'custom') {
      return { since: state.since, until: state.until };
    }
    return { since: '', until: '' };
  }

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.style.display = 'block';
    clearTimeout(global._aavToast);
    global._aavToast = setTimeout(() => { el.style.display = 'none'; }, 3800);
  }

  async function apiFetch(url, opts = {}) {
    const res = await fetch(url, opts);
    if (res.status === 401) {
      promptAuthModal();
      const err = new Error('Authentication required');
      err.isAuth = true;
      throw err;
    }
    return res;
  }

  // Route all ViewerKit file/tree API requests through `apiFetch` so 401 always prompts authentication
  global.ViewerKit.configure?.({ fetchFn: apiFetch });

  async function readApiJson(res) {
    let data = null;
    try {
      data = await res.json();
    } catch {
      throw new Error(`HTTP ${res.status}`);
    }
    if (!res.ok || (data && data.ok === false)) {
      throw new Error(data?.error || `HTTP ${res.status}`);
    }
    return data || {};
  }

  function promptAuthModal() {
    if ($('aavAuthModal')) return;
    const wrap = document.createElement('div');
    wrap.id = 'aavAuthModal';
    wrap.className = 'vk-modal-backdrop';
    wrap.innerHTML = `
      <div class="vk-modal" role="dialog" aria-modal="true" aria-label="${esc(t('authTitle'))}">
        <h3>${esc(t('authTitle'))}</h3>
        <div class="vk-field">
          <input id="aavTokInp" type="password" autocomplete="current-password" aria-label="${esc(t('authTitle'))}" placeholder="${esc(t('authPlaceholder'))}" />
        </div>
        <div class="vk-modal-foot">
          <button class="vk-btn primary" id="aavTokBtn" type="button">${esc(t('authSubmit'))}</button>
        </div>
      </div>
    `;
    document.body.appendChild(wrap);
    const submit = async () => {
      const tok = $('aavTokInp').value.trim();
      if (!tok) return;
      const r = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Archive-Viewer-CSRF': '1' },
        body: JSON.stringify({ token: tok }),
      });
      if (r.ok) {
        wrap.remove();
        bootstrap();
      } else {
        let errMsg = t('authInvalid');
        try {
          const ej = await r.json();
          if (r.status !== 401 && ej?.error) errMsg = ej.error;
        } catch {}
        showToast(errMsg);
      }
    };
    $('aavTokBtn').addEventListener('click', submit);
    $('aavTokInp').addEventListener('keydown', e => {
      if (e.key === 'Enter') submit();
      else if (e.key === 'Escape') wrap.remove();
    });
    $('aavTokInp').focus();
  }

  const workbench = global.ViewerKit.createFileWorkbench({
    splitHostEl: $('splitHost'),
    drawerEl: $('fileDrawer'),
    resizerEl: $('drawerResizer'),
    onFileActivated: fp => {
      if (fileBrowser) {
        fileBrowser.setActivePath(fp);
        fileBrowser.selectRootForPath(fp);
      }
    },
    onOpenThread: tid => openT3Thread(tid),
    onBrowseDir: dir => switchSidebar('files', dir),
    onToast: showToast,
  });

  function openFile(filePath, line = 1, fromSession = false) {
    workbench.openFile(filePath, { line, split: Boolean(fromSession && state.lastSession) });
  }

  async function openT3Thread(tid) {
    if (state.sources.some(s => s.id === 't3')) {
      if (state.activeSource !== 't3') {
        await selectSource('t3', { skipList: false });
      }
      await openSession('t3', tid);
    } else {
      navigator.clipboard?.writeText(tid);
      showToast(t('copiedId') + ': ' + tid);
    }
  }

  function applyI18nLabels() {
    const isMcp = state.activeSource === '__mcp__';
    const isHelp = Boolean(state.viewingHelp);
    $('q').placeholder = isMcp ? t('mcpPlaceholder') : t('searchPlaceholder');
    $('q').setAttribute('aria-label', isMcp ? t('mcpPlaceholder') : t('searchPlaceholder'));
    $('role').options[0].textContent = t('allRoles');
    $('role').options[1].textContent = t('onlyUser');
    $('role').options[2].textContent = t('onlyAsst');
    const dr = $('dateRange');
    dr.options[0].textContent = t('dateAll');
    dr.options[1].textContent = t('dateToday');
    dr.options[2].textContent = t('date7d');
    dr.options[3].textContent = t('date30d');
    dr.options[4].textContent = t('dateCustom');
    $('lblRegex').textContent = t('regex');
    $('btnSearch').textContent = t('search');
    $('btnReset').textContent = t('reset');
    $('btnCompare').textContent = t('compare');
    $('btnCompare').title = t('compareTitle');
    $('btnInspector').textContent = t('inspector');
    $('btnInspector').title = t('inspectorTitle');
    $('btnReload').textContent = '🔄';
    $('btnReload').title = t('reloadTitle');
    $('btnReload').setAttribute('aria-label', t('reloadTitle'));
    $('btnEditorCfg').textContent = '⚙️';
    $('btnEditorCfg').title = t('editorCfgTitle');
    $('btnEditorCfg').setAttribute('aria-label', t('editorCfgTitle'));
    $('btnShortcuts').title = t('shortcutsBtnTitle');
    $('btnShortcuts').setAttribute('aria-label', t('shortcutsBtnTitle'));
    $('btnFontDown').title = t('fontDownTitle');
    $('btnFontDown').setAttribute('aria-label', t('fontDownTitle'));
    $('btnFontUp').title = t('fontUpTitle');
    $('btnFontUp').setAttribute('aria-label', t('fontUpTitle'));
    $('btnLang').textContent = t('langLabel');
    $('btnLang').title = t('langBtnTitle');
    $('btnLang').setAttribute('aria-label', t('langBtnTitle'));
    $('btnHelp').textContent = t('help');
    $('btnHelp').title = t('helpTitle');
    $('btnHelp').setAttribute('aria-label', t('helpTitle'));
    $('btnHelpGuide').textContent = t('helpBtnGuide');
    $('btnHelpManual').textContent = t('helpBtnManual');
    $('btnHelpReadme').textContent = t('helpBtnReadme');
    $('btnHelpBack').textContent = t('helpBtnBack');
    if (isHelp) {
      $('vTitle').textContent =
        state.viewingHelp === 'guide'
          ? t('helpGuideTitle')
          : state.viewingHelp === 'readme'
            ? t('helpReadmeTitle')
            : t('helpManualTitle');
    }
    $('tabSessions').textContent = t('tabSessions');
    $('tabFiles').textContent = t('tabFiles');
    $('btnBrowseWs').textContent = t('browseWs');
    $('btnCopyId').textContent = t('copyId');
    $('btnExport').textContent = t('exportMd');
    $('btnRecall').textContent = t('recall');
    $('lblRecallRestart').textContent = t('recallRestart');
    $('btnOutline').textContent = isHelp ? t('helpOutlineBtn') : t('outline');
    $('btnInFind').textContent = isHelp ? t('helpFindBtn') : t('inFind');
    $('inFindInp').placeholder = isHelp ? t('helpFindPlaceholder') : t('inFindPlaceholder');
    $('inFindInp').setAttribute('aria-label', isHelp ? t('helpFindPlaceholder') : t('inFindPlaceholder'));
    $('outlineTitle').textContent = isHelp ? t('helpTocTitle') : t('outlineTitle');
    const modeSel = $('mcpMode');
    modeSel.options[0].textContent = t('modeHybrid');
    modeSel.options[1].textContent = t('modeSemantic');
    modeSel.options[2].textContent = t('modeDocs');
    modeSel.options[3].textContent = t('modeCode');
    modeSel.options[4].textContent = t('modeWorkspace');
    const scopeSel = $('mcpScope');
    scopeSel.options[0].textContent = t('scopeCurated');
    scopeSel.options[1].textContent = t('scopeSessions');
    scopeSel.options[2].textContent = t('scopeAll');
    if ($('emptyMsg')) $('emptyMsg').textContent = state.sources.length ? t('emptyHint') : t('noSources');
    updateStarButton();
  }

  function activeSourceObj() {
    return state.sources.find(s => s.id === state.activeSource) || null;
  }

  function syncToolbarControls() {
    const isMcp = state.activeSource === '__mcp__';
    const isAddon = state.activeSource === '__addon__';
    const isAll = state.activeSource === '__all__';
    const isStar = state.activeSource === '__starred__';
    const src = activeSourceObj();
    const caps = src?.capabilities || {};
    const hideRole = isMcp || isAddon || isStar || (!isAll && !caps.roleFilter);
    const hideRegex = isMcp || isAddon || isStar || (!isAll && !caps.regex);
    const hideDate = isMcp || isAddon || isStar;
    $('role').classList.toggle('vk-hidden', hideRole);
    $('regexWrap').classList.toggle('vk-hidden', hideRegex);
    $('dateRange').classList.toggle('vk-hidden', hideDate);
    const showCustomDate = !hideDate && state.datePreset === 'custom';
    $('dateSince').classList.toggle('vk-hidden', !showCustomDate);
    $('dateUntil').classList.toggle('vk-hidden', !showCustomDate);
    $('mcpMode').classList.toggle('vk-hidden', !isMcp);
    $('mcpScope').classList.toggle('vk-hidden', !isMcp);
    const hasFilters = !hideRole || !hideRegex || !hideDate || isMcp;
    $('filterSep').classList.toggle('vk-hidden', !hasFilters);
    $('filterZone').classList.toggle('vk-hidden', !hasFilters);
    const mcpConfigured = Boolean(state.health?.mcp?.configured);
    const mcpCaps = state.health?.mcp?.capabilities || {};
    $('grpMcpTools').classList.toggle('vk-hidden', !mcpConfigured);
    $('btnCompare').disabled = !mcpCaps.semantic;
    $('mcpMode').querySelector('option[value="semantic"]').disabled = !mcpCaps.semantic;
    $('mcpMode').querySelector('option[value="code"]').disabled = !mcpCaps.code;
    $('mcpMode').querySelector('option[value="workspace"]').disabled = !mcpCaps.workspace;
    if (!mcpCaps.hybrid && $('mcpMode').value === 'hybrid') $('mcpMode').value = 'docs';
    applyI18nLabels();
  }

  function renderSourceBar() {
    const bar = $('sourceBar');
    const pills = [];
    if (state.sources.length > 1) {
      pills.push(`<button type="button" class="src-pill ${state.activeSource === '__all__' ? 'active' : ''}" data-src="__all__">${esc(t('allSources'))}</button>`);
      pills.push('<span class="src-sep" aria-hidden="true"></span>');
    }
    for (const s of state.sources) {
      const h = state.health?.sources?.find(x => x.id === s.id);
      const cnt = h && typeof h.count === 'number' ? ` (${h.count})` : '';
      pills.push(`<button type="button" class="src-pill ${state.activeSource === s.id ? 'active' : ''}" data-src="${esc(s.id)}">${esc(s.label)}${cnt}</button>`);
    }
    if (state.sources.length) {
      pills.push('<span class="src-sep" aria-hidden="true"></span>');
    }
    pills.push(`<button type="button" class="src-pill ${state.activeSource === '__starred__' ? 'active' : ''}" data-src="__starred__">${esc(t('starred'))}${state.bookmarks.length ? ` (${state.bookmarks.length})` : ''}</button>`);
    if (state.health?.mcp?.configured) {
      pills.push(`<button type="button" class="src-pill mcp-pill ${state.activeSource === '__mcp__' ? 'active' : ''}" data-src="__mcp__" title="${esc(t('mcpSourceTitle'))}">${esc(t('mcpSource'))}</button>`);
    } else {
      const hasCand = (state.health?.mcp?.onboardingCandidatesCount || 0) > 0;
      pills.push(`<button type="button" class="src-pill addon-pill ${state.activeSource === '__addon__' ? 'active' : ''}" data-src="__addon__" title="${esc(t('addonPillTitle'))}">${esc(t('addonPill'))}${hasCand ? '<span class="addon-dot" aria-hidden="true"></span>' : ''}</button>`);
    }
    bar.innerHTML = pills.join('');
    bar.querySelectorAll('.src-pill').forEach(el => {
      el.addEventListener('click', () => selectSource(el.dataset.src));
    });
  }

  async function selectSource(srcId, opts = {}) {
    if (srcId === '__mcp__' && !state.health?.mcp?.configured) {
      srcId = '__addon__';
    }
    state.activeSource = srcId;
    state.group = '';
    renderSourceBar();
    syncToolbarControls();
    const keepHelpDoc = srcId === '__addon__' ? null : (state.viewingHelp || null);
    if (srcId === '__addon__' || srcId === '__mcp__') {
      global.ViewerKit.syncUrlParams({ source: srcId, session: null, sessionSource: null, doc: keepHelpDoc });
    } else if (state.lastSession) {
      global.ViewerKit.syncUrlParams({
        source: srcId,
        session: state.lastSession.id,
        sessionSource: srcId !== state.lastSession.source ? state.lastSession.source : null,
        doc: null,
      });
    } else {
      global.ViewerKit.syncUrlParams({ source: srcId, doc: keepHelpDoc });
    }
    if (srcId === '__addon__') {
      listReqSeq++;
      $('groupBar').innerHTML = '';
      $('statusLine').textContent = t('statusAddon');
      await openAddonOnboarding();
      return;
    }
    if (srcId === '__mcp__') {
      listReqSeq++;
      $('groupBar').innerHTML = '';
      $('statusLine').textContent = state.health?.mcp?.profileLabel || 'MCP Search';
      renderMcpList(state.mcpHits);
      return;
    }
    if (srcId === '__starred__') {
      listReqSeq++;
      $('groupBar').innerHTML = '';
      renderStarredList();
      return;
    }
    if (srcId === '__all__') {
      $('groupBar').innerHTML = '';
      if (!opts.skipList) await loadCrossSourceList();
      return;
    }
    await loadGroups();
    if (!opts.skipList) await loadList();
  }

  /* ---------------- Contextual Nudge & Optional Add-on Onboarding ---------------- */

  function buildContextualNudgeHtml({ zeroHits = false, metadataOnly = false, truncated = false } = {}) {
    if (state.health?.mcp?.configured || !state.q) return '';
    if (!zeroHits && !metadataOnly && !truncated) return '';
    const msg = metadataOnly ? t('nudgeDshMeta') : truncated ? t('nudgeTruncated') : t('nudgeZeroHits');
    return `
      <div class="aav-nudge">
        <div>${esc(msg)}</div>
        <button type="button" class="aav-nudge-btn" data-open-addon="1">${esc(t('nudgeAction'))}</button>
      </div>
    `;
  }

  const NON_LOCAL_INDEX_SOURCES = new Set(['t3', 'dsh']);

  function syncRuntimeFallbackState({ indexFallback = false, degradedReason = '', recoveredIndexed = false } = {}) {
    const li = state.health?.localIndex;
    if (indexFallback) {
      if (li) {
        const wasAvailable = Boolean(li.available);
        state.health.localIndex = {
          ...li,
          enabled: true,
          available: false,
          degradedReason: degradedReason || li.degradedReason || 'SQLite local index fallback',
        };
        updateHealthBadge(state.health);
        if (wasAvailable || (degradedReason && degradedReason !== li.degradedReason)) {
          refreshHealth().catch(() => {});
        }
      } else {
        refreshHealth().catch(() => {});
      }
    } else if (recoveredIndexed && li?.enabled && !li.available) {
      refreshHealth().catch(() => {});
    }
  }

  function buildZeroHitDiagHtml({ sourceId = '__all__', engines = [], indexFallback = false, unsupportedSources = [] } = {}) {
    if (!state.q) return '';
    const hints = [];
    if (unsupportedSources.length > 0) {
      hints.push(t('diagRegexUnsupported', { sources: unsupportedSources.join(', ') }));
    }
    const li = state.health?.localIndex;
    const isDegraded = Boolean(indexFallback || (li?.enabled && !li?.available));
    const usedFallbackScan = Boolean(
      indexFallback ||
      (engines.length > 0 ? engines.includes('scan') : !NON_LOCAL_INDEX_SOURCES.has(sourceId)),
    );
    const showDegraded = isDegraded && usedFallbackScan;
    if (showDegraded) hints.push(t('diagDegradedHint'));

    const allSources = state.health?.sources || [];
    const scopedSources = sourceId === '__all__'
      ? allSources
      : allSources.filter(s => s.id === sourceId);
    const skippedTotal = scopedSources.reduce((acc, s) => {
      const idxSkipped = Number(li?.sources?.[s.id]?.skipped || 0);
      return acc + Number(s.skippedCount || 0) + idxSkipped;
    }, 0);
    if (skippedTotal > 0) hints.push(t('diagSkippedHint', { n: skippedTotal }));

    const regexActiveForScope = Boolean(
      state.regex && (sourceId === '__all__' || activeSourceObj()?.capabilities?.regex),
    );
    const hasFilters = Boolean(state.role || state.datePreset || state.since || state.until || state.group || regexActiveForScope);
    if (hasFilters) hints.push(t('diagFiltersHint'));
    if (!hints.length) return '';

    const needStatusBtn = showDegraded || skippedTotal > 0;
    const isWarn = needStatusBtn || unsupportedSources.length > 0;
    return `
      <div class="aav-diag-card${isWarn ? ' warn' : ''}">
        ${hints.map(h => `<div>${esc(h)}</div>`).join('')}
        ${needStatusBtn ? `<div class="aav-diag-actions"><button type="button" class="aav-diag-btn" data-open-status="1">${esc(t('diagOpenStatus'))}</button></div>` : ''}
      </div>
    `;
  }

  function bindNudgeButtons(container) {
    container.querySelectorAll('[data-open-addon]').forEach(btn => {
      btn.addEventListener('click', () => selectSource('__addon__'));
    });
    container.querySelectorAll('[data-open-status]').forEach(btn => {
      btn.addEventListener('click', () => openStatusModal());
    });
  }

  async function openAddonOnboarding() {
    const viewSeq = ++mainViewReqSeq;
    setHelpModeUI(null);
    state.lastSession = null;
    updateStarButton();
    setOutlineVisible(false);
    setInFindVisible(false);
    $('viewerHead').classList.remove('vk-hidden');
    $('vTitle').textContent = t('addonTitle');
    $('vSub').textContent = t('addonSub');
    $('btnBrowseWs').classList.add('vk-hidden');
    $('btnRecall').classList.add('vk-hidden');
    $('recallRestartWrap').classList.add('vk-hidden');
    $('btnOutline').classList.add('vk-hidden');
    $('btnInFind').classList.add('vk-hidden');
    $('btnCopyId').classList.add('vk-hidden');
    $('btnExport').classList.add('vk-hidden');

    const box = $('messages');
    box.innerHTML = `<div class="empty">${esc(t('loading'))}</div>`;

    let info = { candidates: [], commands: {} };
    try {
      const r = await apiFetch('/api/mcp/onboarding');
      const j = await r.json();
      if (j.ok) info = j;
    } catch {}
    if (viewSeq !== mainViewReqSeq) return;

    const cands = Array.isArray(info.candidates) ? info.candidates : [];
    const cmdAuto = info.commands?.linkAuto || 'archive-viewer mcp link --config ./archive-viewer.local.json';
    const cmdDir = info.commands?.linkDir || 'archive-viewer mcp link ~/gitea-search-mcp --mirror-root /srv/gitea-mirror --owners my-org --config ./archive-viewer.local.json';
    const cmdDemo = info.commands?.quickstartDemo || [
      'git clone https://github.com/offzen/gitea-search-mcp.git ~/gitea-search-mcp',
      "cd ~/gitea-search-mcp && npm ci --no-audit --no-fund && python3 -m venv .venv && .venv/bin/pip install '.[fts]'",
      'bash scripts/quickstart-local.sh /tmp/gitea-search-mcp-demo',
      'archive-viewer mcp link ~/gitea-search-mcp --mirror-root /tmp/gitea-search-mcp-demo --owners local --config ./archive-viewer.local.json',
    ].join('\n');

    const detectedBlock = cands.length
      ? `
        <section class="aav-addon-step detected">
          <div class="aav-addon-step-head">
            <h4>${esc(t('addonDetectedTitle'))}</h4>
            <button type="button" data-copy-cmd="auto">${esc(t('addonCopyBtn'))}</button>
          </div>
          <ul class="aav-cand-list">
            ${cands.map(c => `<li><strong>${esc(c.sourceLabel)}</strong> — <code>${esc(c.displayCommand)}</code></li>`).join('')}
          </ul>
          <div style="font-size:12px;color:var(--muted);margin-bottom:6px">${esc(t('addonDetectedHint'))}</div>
          <pre class="aav-addon-pre">${esc(cmdAuto)}</pre>
        </section>
      `
      : '';

    box.innerHTML = `
      <div class="aav-addon-wrap">
        <article class="msg">
          <div class="msg-body" style="font-size:13.5px">${esc(t('addonIntro'))}</div>
        </article>

        <div class="aav-addon-grid">
          <div class="aav-addon-card">
            <h4>${esc(t('addonFeat1Title'))}</h4>
            <p>${esc(t('addonFeat1Desc'))}</p>
          </div>
          <div class="aav-addon-card">
            <h4>${esc(t('addonFeat2Title'))}</h4>
            <p>${esc(t('addonFeat2Desc'))}</p>
          </div>
          <div class="aav-addon-card">
            <h4>${esc(t('addonFeat3Title'))}</h4>
            <p>${esc(t('addonFeat3Desc'))}</p>
          </div>
        </div>

        ${detectedBlock}

        <section class="aav-addon-step">
          <div class="aav-addon-step-head">
            <h4>${esc(t('addonQuickDemoTitle'))}</h4>
            <button type="button" data-copy-cmd="demo">${esc(t('addonCopyBtn'))}</button>
          </div>
          <pre class="aav-addon-pre">${esc(cmdDemo)}</pre>
        </section>

        <section class="aav-addon-step">
          <div class="aav-addon-step-head">
            <h4>${esc(t('addonProdLinkTitle'))}</h4>
            <button type="button" data-copy-cmd="dir">${esc(t('addonCopyBtn'))}</button>
          </div>
          <pre class="aav-addon-pre">${esc(cmdDir)}</pre>
        </section>

        <div class="aav-addon-foot">
          <span style="font-size:12px;color:var(--muted)">${esc(t('addonCompatNote'))}</span>
          <button type="button" class="primary" id="btnAddonReloadCheck">${esc(t('addonReloadBtn'))}</button>
        </div>
      </div>
    `;

    const cmdLookup = { auto: cmdAuto, demo: cmdDemo, dir: cmdDir };
    box.querySelectorAll('[data-copy-cmd]').forEach(btn => {
      btn.addEventListener('click', () => {
        const txt = cmdLookup[btn.dataset.copyCmd] || '';
        navigator.clipboard?.writeText(txt);
        showToast(t('addonCopied'));
      });
    });

    $('btnAddonReloadCheck').addEventListener('click', async () => {
      await hotReloadAll({ silentToast: true });
      if (state.health?.mcp?.configured) {
        showToast(t('addonActivated'));
        await selectSource('__mcp__');
      } else {
        showToast(t('addonStillUnconfigured'));
      }
    });
  }

  async function switchSidebar(tab, preferredRoot) {
    document.querySelectorAll('.side-tab').forEach(el => {
      const isAct = el.dataset.side === tab;
      el.classList.toggle('active', isAct);
      el.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
    $('paneSessions').classList.toggle('vk-hidden', tab !== 'sessions');
    $('paneFiles').classList.toggle('vk-hidden', tab !== 'files');
    if (tab === 'files') {
      if (!filesInitialized) {
        filesInitialized = true;
        fileBrowser = global.ViewerKit.createFileBrowser({
          container: $('paneFiles'),
          onSelectFile: (fp, ln) => openFile(fp, ln, false),
          onToast: showToast,
        });
      }
      await fileBrowser.loadRoots(preferredRoot);
    }
  }

  async function loadGroups() {
    const seq = ++groupReqSeq;
    const src = activeSourceObj();
    const bar = $('groupBar');
    if (!src || !src.capabilities?.groups) {
      bar.innerHTML = '';
      return;
    }
    const targetSrcId = src.id;
    try {
      const r = await apiFetch(`/api/sources/${encodeURIComponent(src.id)}/groups`);
      const j = await readApiJson(r);
      if (seq !== groupReqSeq || state.activeSource !== targetSrcId) return;
      const items = j.items || [];
      const total = items.reduce((a, b) => a + (b.count || 0), 0);
      const pills = [{ id: '', label: `${t('all')} (${total})` }].concat(
        items.map(g => ({ id: g.id, label: `${g.label} (${g.count})` })),
      );
      bar.innerHTML = pills
        .map(p => `<span class="pill ${state.group === p.id ? 'active' : ''}" role="button" tabindex="0" data-grp="${esc(p.id)}">${esc(p.label)}</span>`)
        .join('');
      bar.querySelectorAll('.pill').forEach(el => {
        el.addEventListener('click', () => {
          state.group = el.dataset.grp;
          loadGroups();
          loadList();
        });
      });
    } catch {
      if (state.activeSource === targetSrcId) bar.innerHTML = '';
    }
  }

  /**
   * Matches against the RAW unescaped string and HTML-escapes slices individually
   * so HTML entities (`&quot;`, `&amp;`, `&lt;`, `&#39;`) are never split or corrupted.
   */
  function highlightText(text, q, isRegex) {
    const raw = String(text || '');
    if (!q) return esc(raw);
    let rx;
    try {
      if (isRegex && (q.length > 256 || /\([^()]*[+*?|][^()]*\)\s*(?:[+*]|\{\d*,?\d*\})/.test(q.replace(/\\[\s\S]/g, 'x')))) {
        return esc(raw);
      }
      const pat = isRegex
        ? q
        : q.trim().split(/\s+/).filter(Boolean).map(tok => tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
      if (!pat) return esc(raw);
      rx = new RegExp(pat, 'gi');
    } catch {
      return esc(raw);
    }
    let out = '';
    let last = 0;
    let m;
    while ((m = rx.exec(raw))) {
      if (!m[0]) { rx.lastIndex++; continue; }
      if (m.index > last) out += esc(raw.slice(last, m.index));
      out += `<mark>${esc(m[0])}</mark>`;
      last = m.index + m[0].length;
    }
    out += esc(raw.slice(last));
    return out;
  }

  function renderSessionCardHtml(it, sourceId, showHighlight) {
    const tierBadge = it.tier === 'hot'
      ? '<span class="pill hot">HOT</span>'
      : it.tier === 'cold'
        ? '<span class="pill cold">COLD</span>'
        : '';
    const starMark = isStarred(sourceId, it.id) ? '⭐ ' : '';
    const isActive = state.selectedId === it.id && (!state.selectedSource || state.selectedSource === sourceId);
    // Keep `<div class="item..." data-id="..." data-src="..."` prefix order intact for VM harness compatibility
    return `
      <div class="item ${isActive ? 'active' : ''}" data-id="${esc(it.id)}" data-src="${esc(sourceId)}" role="button" tabindex="0">
        <div class="item-title">${starMark}${showHighlight ? highlightText(it.title, state.q, state.regex) : esc(it.title)}</div>
        <div class="item-meta">
          ${tierBadge}
          ${it.group ? `<span class="badge">${esc(it.group)}</span>` : ''}
          ${it.role ? `<span class="badge">${esc(it.role)}</span>` : ''}
          ${typeof it.messageCount === 'number' ? `<span>${it.messageCount} msgs</span>` : ''}
          ${it.sizeKB ? `<span>${it.sizeKB} KB</span>` : ''}
          ${it.archived ? '<span class="badge arch">ARCH</span>' : ''}
          <span>${esc((it.updatedAt || '').slice(0, 16).replace('T', ' '))}</span>
        </div>
        ${it.snippet ? `<div class="item-snip">${showHighlight ? highlightText(it.snippet, state.q, state.regex) : esc(it.snippet)}</div>` : ''}
      </div>
    `;
  }

  function renderStarredList() {
    const listEl = $('list');
    const qLow = (state.q || '').toLowerCase();
    const items = qLow
      ? state.bookmarks.filter(b => `${b.title} ${b.group} ${b.source} ${b.id}`.toLowerCase().includes(qLow))
      : state.bookmarks;
    $('statusLine').textContent = t('statusStarred', { n: items.length });
    if (!items.length) {
      listEl.innerHTML = `<div class="empty">${esc(t('noStarred'))}</div>`;
      return;
    }
    listEl.innerHTML = items.map(b => renderSessionCardHtml({ ...b, group: `${b.source}${b.group ? ' · ' + b.group : ''}` }, b.source, Boolean(qLow))).join('');
    listEl.querySelectorAll('.item').forEach(el => {
      el.addEventListener('click', () => openSession(el.dataset.src, el.dataset.id));
    });
  }

  async function loadCrossSourceList() {
    const seq = ++listReqSeq;
    const listEl = $('list');
    const st = $('statusLine');
    const params = new URLSearchParams();
    if (state.q) params.set('q', state.q);
    if (state.role) params.set('role', state.role);
    if (state.regex) params.set('regex', '1');
    const { since, until } = getActiveDateBounds();
    if (since) params.set('since', since);
    if (until) params.set('until', until);
    params.set('limit', state.q ? '25' : '15');

    st.textContent = t('loading');
    try {
      const r = await apiFetch('/api/search?' + params.toString());
      const data = await readApiJson(r);
      if (seq !== listReqSeq) return;
      const allResults = data.results || [];
      const groups = allResults.filter(g => g.items && g.items.length > 0);
      const failed = allResults.filter(g => g.error);
      const unsupported = allResults.filter(g => g.engine === 'unsupported');
      const unsupportedNames = unsupported.map(u => u.label || u.source);
      const anyMetadataOnly = allResults.some(g => g.metadataOnly);
      const anyTruncated = Boolean(data.truncated) || allResults.some(g => g.truncated);
      const usedIndexedScan = Boolean(
        state.q && !state.regex && allResults.some(g => g.engine === 'scan' && !NON_LOCAL_INDEX_SOURCES.has(g.source)),
      );
      const runtimeFallback = Boolean(
        data.indexFallback ||
        allResults.some(g => g.indexFallback) ||
        (state.health?.localIndex?.enabled && usedIndexedScan),
      );
      const recoveredIndexed = Boolean(
        state.q && !runtimeFallback && allResults.some(g => g.engine === 'local-fts5' || g.engine === 'local-like'),
      );
      const fallbackReason = data.degradedReason || allResults.find(g => g.degradedReason)?.degradedReason || '';
      if (state.q) {
        syncRuntimeFallbackState({ indexFallback: runtimeFallback, degradedReason: fallbackReason, recoveredIndexed });
      }

      let statusTxt = state.q
        ? t('statusCrossSearch', { q: state.q, n: data.totalHits || 0 })
        : t('statusCrossList', { n: data.totalHits || 0 });
      if (failed.length) statusTxt += t('statusPartialError', { n: failed.length });
      if (unsupportedNames.length) statusTxt += t('statusRegexSkipped', { sources: unsupportedNames.join(', ') });
      if (runtimeFallback) statusTxt += t('statusIndexFallback');
      if (anyTruncated) statusTxt += t('statusTruncated');
      st.textContent = statusTxt;

      const errHtml = failed.length
        ? `<div class="aav-err-banner">
            <strong>${esc(t('queryErrorTitle'))} (${failed.length})</strong>
            ${failed.map(f => `<div class="aav-err-item"><span class="badge">${esc(f.label || f.source)}</span> ${esc(f.error)}</div>`).join('')}
          </div>`
        : '';

      const unsupportedBannerHtml = unsupportedNames.length
        ? `<div class="aav-diag-card warn"><div>${esc(t('diagRegexUnsupported', { sources: unsupportedNames.join(', ') }))}</div></div>`
        : '';

      const nudgeHtml = buildContextualNudgeHtml({
        zeroHits: Boolean(state.q && groups.length === 0 && failed.length === 0),
        metadataOnly: anyMetadataOnly,
        truncated: anyTruncated,
      });

      if (!groups.length && failed.length) {
        const hasHealthySources = allResults.length > failed.length;
        const diagHtml = state.q && hasHealthySources
          ? buildZeroHitDiagHtml({
              sourceId: '__all__',
              engines: allResults.filter(r => !r.error).map(r => r.engine),
              indexFallback: runtimeFallback,
              unsupportedSources: unsupportedNames,
            })
          : '';
        listEl.innerHTML = errHtml + (hasHealthySources ? `<div class="empty">${esc(state.q ? t('noResults') : t('noSessions'))}</div>` + diagHtml : '');
        bindNudgeButtons(listEl);
        return;
      }

      if (!groups.length) {
        const diagHtml = state.q
          ? buildZeroHitDiagHtml({
              sourceId: '__all__',
              engines: allResults.map(r => r.engine),
              indexFallback: runtimeFallback,
              unsupportedSources: unsupportedNames,
            })
          : '';
        listEl.innerHTML = `<div class="empty">${esc(state.q ? t('noResults') : t('noSessions'))}</div>` + diagHtml + nudgeHtml;
        bindNudgeButtons(listEl);
        return;
      }
      listEl.innerHTML = errHtml + unsupportedBannerHtml + groups.map(g => {
        const truncSuffix = g.truncated ? ' · ⚠' : '';
        const hdr = `<div class="aav-group-hdr"><span>${esc(g.label)}</span><span>${g.count} · ${esc(g.engine)}${truncSuffix}</span></div>`;
        const rows = g.items.map(it => renderSessionCardHtml(it, g.source, Boolean(state.q))).join('');
        return hdr + rows;
      }).join('') + nudgeHtml;
      listEl.querySelectorAll('.item').forEach(el => {
        el.addEventListener('click', () => openSession(el.dataset.src, el.dataset.id));
      });
      bindNudgeButtons(listEl);
    } catch (err) {
      if (seq !== listReqSeq || err?.isAuth) return;
      const msg = err instanceof Error ? err.message : String(err);
      st.textContent = t('statusError', { err: msg });
      listEl.innerHTML = `<div class="aav-err-banner"><strong>${esc(t('queryErrorTitle'))}</strong><div>${esc(msg)}</div></div>`;
    }
  }

  async function loadList() {
    const seq = ++listReqSeq;
    const src = activeSourceObj();
    const listEl = $('list');
    const st = $('statusLine');
    if (!src) {
      st.textContent = '';
      listEl.innerHTML = `<div class="empty">${esc(t('noSources'))}</div>`;
      return;
    }

    const params = new URLSearchParams();
    if (state.group) params.set('group', state.group);
    if (state.q) params.set('q', state.q);
    if (state.role && src.capabilities?.roleFilter) params.set('role', state.role);
    if (state.regex && src.capabilities?.regex) params.set('regex', '1');
    const { since, until } = getActiveDateBounds();
    if (since) params.set('since', since);
    if (until) params.set('until', until);
    params.set('limit', '150');

    st.textContent = t('loading');
    try {
      const r = await apiFetch(`/api/sources/${encodeURIComponent(src.id)}/sessions?` + params.toString());
      const data = await readApiJson(r);
      if (seq !== listReqSeq) return;
      const items = data.items || [];
      const isSearch = data.mode === 'search';
      const usedIndexedScan = Boolean(
        isSearch && !state.regex && data.engine === 'scan' && !NON_LOCAL_INDEX_SOURCES.has(src.id),
      );
      const runtimeFallback = Boolean(
        isSearch && (data.indexFallback || (state.health?.localIndex?.enabled && usedIndexedScan)),
      );
      const recoveredIndexed = Boolean(
        isSearch && !runtimeFallback && (data.engine === 'local-fts5' || data.engine === 'local-like'),
      );
      if (isSearch) {
        syncRuntimeFallbackState({
          indexFallback: runtimeFallback,
          degradedReason: data.degradedReason || '',
          recoveredIndexed,
        });
      }

      let statusTxt = isSearch
        ? t('statusSearch', { q: state.q, engine: data.engine || 'scan', n: items.length })
        : t('statusList', { n: items.length });
      if (runtimeFallback) statusTxt += t('statusIndexFallback');
      if (data.truncated) statusTxt += t('statusTruncated');
      st.textContent = statusTxt;

      const nudgeHtml = isSearch
        ? buildContextualNudgeHtml({
            zeroHits: items.length === 0,
            metadataOnly: Boolean(data.metadataOnly),
            truncated: Boolean(data.truncated),
          })
        : '';

      if (!items.length) {
        const diagHtml = isSearch
          ? buildZeroHitDiagHtml({ sourceId: src.id, engines: [data.engine], indexFallback: runtimeFallback })
          : '';
        listEl.innerHTML = `<div class="empty">${esc(isSearch ? t('noResults') : t('noSessions'))}</div>` + diagHtml + nudgeHtml;
        bindNudgeButtons(listEl);
        return;
      }

      listEl.innerHTML = items.map(it => renderSessionCardHtml(it, src.id, data.mode === 'search')).join('') + nudgeHtml;
      listEl.querySelectorAll('.item').forEach(el => {
        el.addEventListener('click', () => openSession(src.id, el.dataset.id));
      });
      bindNudgeButtons(listEl);
    } catch (err) {
      if (seq !== listReqSeq || err?.isAuth) return;
      const msg = err instanceof Error ? err.message : String(err);
      st.textContent = t('statusError', { err: msg });
      listEl.innerHTML = `<div class="aav-err-banner"><strong>${esc(t('queryErrorTitle'))} (${esc(src.label)})</strong><div>${esc(msg)}</div></div>`;
    }
  }

  /* ---------------- Session Outline & In-Session Find ---------------- */

  function renderOutline(msgs) {
    const listEl = $('outlineList');
    const prompts = [];
    msgs.forEach((m, idx) => {
      if (m.role === 'user') {
        const txt = String(m.text || '').replace(/\s+/g, ' ').trim();
        prompts.push({ idx, num: prompts.length + 1, text: txt.slice(0, 90), ts: (m.createdAt || '').slice(0, 16).replace('T', ' ') });
      }
    });
    if (!prompts.length) {
      listEl.innerHTML = `<div class="empty" style="padding:18px 8px;font-size:12px">${esc(t('outlineEmpty'))}</div>`;
      return;
    }
    listEl.innerHTML = prompts.map(p => `
      <div class="aav-outline-item" role="button" tabindex="0" data-midx="${p.idx}">
        <span class="aav-outline-num">#${p.num}</span>${esc(p.text)}
        ${p.ts ? `<span class="aav-outline-ts">${esc(p.ts)}</span>` : ''}
      </div>
    `).join('');
    listEl.querySelectorAll('.aav-outline-item').forEach(el => {
      el.addEventListener('click', () => {
        const target = $('messages').querySelector(`article[data-msg-idx="${el.dataset.midx}"]`);
        if (target) {
          target.scrollIntoView({ behavior: smoothScrollBehavior(), block: 'start' });
          target.classList.add('aav-flash');
          setTimeout(() => target.classList.remove('aav-flash'), 900);
        }
      });
    });
  }

  function setOutlineVisible(show) {
    state.showOutline = Boolean(show);
    $('outlinePanel').classList.toggle('vk-hidden', !state.showOutline);
    $('btnOutline').classList.toggle('primary', state.showOutline);
  }

  function focusInFindHit(delta) {
    if (!state.inFindHits.length) return;
    state.inFindHits.forEach(h => h.classList.remove('vk-find-cur'));
    state.inFindIdx = (state.inFindIdx + delta + state.inFindHits.length) % state.inFindHits.length;
    const cur = state.inFindHits[state.inFindIdx];
    cur.classList.add('vk-find-cur');
    cur.scrollIntoView({ block: 'center' });
    $('inFindCount').textContent = `${state.inFindIdx + 1} / ${state.inFindHits.length}`;
  }

  function runInSessionFind() {
    state.inFindHits = global.ViewerKit.runInFileFind($('messages'), $('inFindInp').value);
    state.inFindIdx = -1;
    $('inFindCount').textContent = state.inFindHits.length ? `1 / ${state.inFindHits.length}` : '0 / 0';
    if (state.inFindHits.length) focusInFindHit(1);
  }

  function setInFindVisible(show) {
    state.showInFind = Boolean(show);
    $('inFindBar').classList.toggle('vk-hidden', !state.showInFind);
    $('btnInFind').classList.toggle('primary', state.showInFind);
    if (state.showInFind) {
      $('inFindInp').focus();
      $('inFindInp').select();
    } else {
      global.ViewerKit.clearFindMarks($('messages'));
      state.inFindHits = [];
      state.inFindIdx = -1;
      $('inFindCount').textContent = '0 / 0';
    }
  }

  function setHelpModeUI(docKey) {
    const prevHelp = state.viewingHelp;
    state.viewingHelp = docKey || null;
    const isHelp = Boolean(state.viewingHelp);
    if (!isHelp && prevHelp) {
      global.ViewerKit.syncUrlParams({ doc: null });
    }
    $('btnHelp').classList.toggle('active', isHelp);
    $('btnHelpGuide').classList.toggle('vk-hidden', !isHelp);
    $('btnHelpManual').classList.toggle('vk-hidden', !isHelp);
    $('btnHelpReadme').classList.toggle('vk-hidden', !isHelp);
    $('btnHelpGuide').classList.toggle('primary', state.viewingHelp === 'guide');
    $('btnHelpManual').classList.toggle('primary', state.viewingHelp === 'manual');
    $('btnHelpReadme').classList.toggle('primary', state.viewingHelp === 'readme');
    $('btnHelpBack').classList.toggle('vk-hidden', !isHelp || !state.prevSessionRef);
    applyI18nLabels();
  }

  function renderDocOutline(container) {
    const listEl = $('outlineList');
    const headings = Array.from(container.querySelectorAll('h2, h3'));
    if (!headings.length) {
      listEl.innerHTML = `<div class="empty" style="padding:18px 8px;font-size:12px">${esc(t('helpTocEmpty'))}</div>`;
      return;
    }
    headings.forEach((h, i) => { h.dataset.docHeadingIdx = String(i); });
    listEl.innerHTML = headings.map((h, i) => {
      const isH3 = h.tagName === 'H3';
      return `<div class="aav-outline-item ${isH3 ? 'h3' : ''}" role="button" tabindex="0" data-hidx="${i}">${esc(h.textContent.trim())}</div>`;
    }).join('');
    listEl.querySelectorAll('.aav-outline-item').forEach(el => {
      el.addEventListener('click', () => {
        listEl.querySelectorAll('.aav-outline-item.active').forEach(x => x.classList.remove('active'));
        el.classList.add('active');
        const target = container.querySelector(`[data-doc-heading-idx="${el.dataset.hidx}"]`);
        if (target) {
          target.scrollIntoView({ behavior: smoothScrollBehavior(), block: 'start' });
        }
      });
    });
  }

  function slugifyHelpHeading(str) {
    return String(str || '')
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replace(/\s+/g, '-');
  }

  function scrollHelpFragment(container, rawFrag) {
    const raw = String(rawFrag || '').replace(/^#+/, '').trim();
    if (!raw) return false;
    let decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch {}
    const byId = Array.from(container.querySelectorAll('[id]')).find(el => el.id === decoded || el.id === raw);
    const wantSlug = slugifyHelpHeading(decoded);
    const byHeading =
      byId ||
      Array.from(container.querySelectorAll('h1, h2, h3, h4')).find(
        h => slugifyHelpHeading(h.textContent) === wantSlug || h.textContent.trim().toLowerCase() === decoded.toLowerCase(),
      );
    if (!byHeading) return false;
    byHeading.scrollIntoView({ behavior: smoothScrollBehavior(), block: 'start' });
    if (byHeading.dataset.docHeadingIdx !== undefined) {
      const listEl = $('outlineList');
      listEl.querySelectorAll('.aav-outline-item.active').forEach(x => x.classList.remove('active'));
      const item = listEl.querySelector(`.aav-outline-item[data-hidx="${byHeading.dataset.docHeadingIdx}"]`);
      if (item) item.classList.add('active');
    }
    return true;
  }

  function resolveHelpRelativePath(baseDir, rawRelPath) {
    let rel = String(rawRelPath || '').replace(/\\/g, '/').trim();
    try { rel = decodeURIComponent(rel); } catch {}
    const combined = rel.startsWith('/') ? rel.slice(1) : (baseDir ? `${baseDir}/${rel}` : rel);
    const out = [];
    for (const seg of combined.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (out.length === 0) return null;
        out.pop();
      } else {
        out.push(seg);
      }
    }
    return out.join('/');
  }

  const BUILTIN_HELP_ROUTES = {
    'docs/user-guide.md': 'guide',
    'docs/manual.md': 'manual',
    'readme.md': 'readme',
  };

  async function openHelpDoc(docKey = 'guide', fragment = '') {
    const normalizedKey = ['guide', 'manual', 'readme'].includes(docKey) ? docKey : 'guide';
    const viewSeq = ++mainViewReqSeq;
    if (state.lastSession && !state.viewingHelp) {
      state.prevSessionRef = { source: state.lastSession.source, id: state.lastSession.id };
    }
    state.lastSession = null;
    setHelpModeUI(normalizedKey);
    updateStarButton();
    global.ViewerKit.syncUrlParams({ doc: normalizedKey, session: null, sessionSource: null });
    $('viewerHead').classList.remove('vk-hidden');
    const defaultFiles = { guide: 'docs/USER-GUIDE.md', manual: 'docs/MANUAL.md', readme: 'README.md' };
    $('vSub').textContent = `v${state.health?.version || '0.3.1'} · ${defaultFiles[normalizedKey]}`;
    $('btnBrowseWs').classList.add('vk-hidden');
    $('btnRecall').classList.add('vk-hidden');
    $('recallRestartWrap').classList.add('vk-hidden');
    $('btnCopyId').classList.add('vk-hidden');
    $('btnExport').classList.add('vk-hidden');
    $('btnOutline').classList.remove('vk-hidden');
    $('btnInFind').classList.remove('vk-hidden');

    const box = $('messages');
    box.innerHTML = `<div class="empty">${esc(t('loading'))}</div>`;
    try {
      const r = await apiFetch(`/api/docs/manual?doc=${encodeURIComponent(normalizedKey)}`);
      const j = await r.json();
      if (viewSeq !== mainViewReqSeq) return;
      if (!j.ok) throw new Error(j.error || 'Failed to load documentation');
      $('vSub').textContent = `v${j.version || state.health?.version || '0.3.1'} · ${j.file}`;
      const rendered = global.ViewerKit.renderMarkdownHtml(j.markdown, { breaks: false });
      box.innerHTML = `<article class="msg vk-readable-center"><div class="msg-body vk-md">${rendered.html}</div></article>`;
      const articleEl = box.firstElementChild;
      const helpBaseDir = normalizedKey === 'readme' ? '' : 'docs';
      if (articleEl) {
        articleEl.querySelectorAll('a[href]').forEach(a => {
          if (a.classList.contains('vk-thread-link') || a.classList.contains('vk-service-link') || a.classList.contains('vk-file-link')) {
            return;
          }
          const rawHref = (a.getAttribute('href') || '').trim();
          if (!rawHref || rawHref.startsWith('#')) return;
          if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawHref)) {
            if (/^https?:/i.test(rawHref)) {
              a.target = '_blank';
              a.rel = 'noopener noreferrer';
            }
            return;
          }
          const hashIdx = rawHref.indexOf('#');
          const rawPath = (hashIdx >= 0 ? rawHref.slice(0, hashIdx) : rawHref).split('?')[0].trim();
          const hashFrag = hashIdx >= 0 ? rawHref.slice(hashIdx + 1) : '';
          if (!rawPath) {
            if (hashFrag) a.setAttribute('href', `#${hashFrag}`);
            return;
          }
          const resolvedRel = resolveHelpRelativePath(helpBaseDir, rawPath);
          if (!resolvedRel) return;
          const targetDocKey = BUILTIN_HELP_ROUTES[resolvedRel.toLowerCase()];
          if (targetDocKey) {
            const p = global.ViewerKit.getUrlParams();
            p.set('doc', targetDocKey);
            p.delete('session');
            p.delete('sessionSource');
            a.setAttribute('href', `?${p.toString()}${hashFrag ? '#' + hashFrag : ''}`);
            a.dataset.helpDocKey = targetDocKey;
            a.dataset.helpFrag = hashFrag;
          } else {
            a.setAttribute(
              'href',
              `https://github.com/offzen/agent-archive-viewer/blob/main/${resolvedRel}${hashFrag ? '#' + hashFrag : ''}`,
            );
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
          }
        });

        articleEl.addEventListener('click', ev => {
          if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
          const a = ev.target.closest('a[href]');
          if (!a) return;
          if (a.classList.contains('vk-thread-link') || a.classList.contains('vk-service-link') || a.classList.contains('vk-file-link')) {
            return;
          }
          if (a.dataset.helpDocKey) {
            ev.preventDefault();
            const targetKey = a.dataset.helpDocKey;
            const targetFrag = a.dataset.helpFrag || '';
            if (targetKey === normalizedKey && targetFrag) {
              scrollHelpFragment(articleEl, targetFrag);
            } else {
              openHelpDoc(targetKey, targetFrag);
            }
            return;
          }
          const rawHref = (a.getAttribute('href') || '').trim();
          if (rawHref.startsWith('#')) {
            ev.preventDefault();
            scrollHelpFragment(articleEl, rawHref);
          }
        });
        global.ViewerKit.bindContainerInteractions(
          articleEl,
          (fp, ln) => openFile(fp, ln, false),
          showToast,
          { onOpenThread: tid => openT3Thread(tid) },
        );
      }
      global.ViewerKit.renderMermaidIn(box);
      renderDocOutline(box);
      setOutlineVisible(true);
      if (fragment) {
        if (!scrollHelpFragment(box, fragment)) box.scrollTop = 0;
      } else {
        box.scrollTop = 0;
      }
      if (state.showInFind && $('inFindInp').value.trim()) runInSessionFind();
    } catch (e) {
      if (viewSeq !== mainViewReqSeq || e?.isAuth) return;
      box.innerHTML = `<div class="empty" style="color:var(--danger)">${esc(e.message)}</div>`;
    }
  }

  async function openSession(sourceId, sid) {
    const viewSeq = ++mainViewReqSeq;
    setHelpModeUI(null);
    state.selectedId = sid;
    state.selectedSource = sourceId;
    document.querySelectorAll('#list .item').forEach(el => {
      el.classList.toggle('active', el.dataset.id === sid && (!sourceId || el.dataset.src === sourceId));
    });
    let d;
    try {
      const r = await apiFetch(`/api/sources/${encodeURIComponent(sourceId)}/sessions/${encodeURIComponent(sid)}`);
      d = await readApiJson(r);
    } catch (err) {
      if (viewSeq === mainViewReqSeq && !err?.isAuth) showToast(err instanceof Error ? err.message : String(err));
      return;
    }
    if (viewSeq !== mainViewReqSeq) return;

    state.lastSession = d;
    const viewSrc = state.activeSource || sourceId;
    global.ViewerKit.syncUrlParams({
      source: viewSrc,
      session: sid,
      sessionSource: viewSrc !== sourceId ? sourceId : null,
      doc: null,
    });

    $('viewerHead').classList.remove('vk-hidden');
    $('vTitle').textContent = d.title;
    $('vSub').textContent = [
      d.source,
      d.group,
      d.id,
      d.provider,
      `${(d.createdAt || '').slice(0, 16)} ~ ${(d.updatedAt || '').slice(0, 16)}`,
      `${(d.messages || []).length} msgs`,
    ].filter(Boolean).join(' · ');

    updateStarButton();
    $('btnOutline').classList.remove('vk-hidden');
    $('btnInFind').classList.remove('vk-hidden');
    $('btnCopyId').classList.remove('vk-hidden');
    $('btnExport').classList.remove('vk-hidden');

    const wsBtn = $('btnBrowseWs');
    if (d.workspace && (d.workspace.startsWith('/') || /^[A-Za-z]:[\\/]/.test(d.workspace))) {
      wsBtn.classList.remove('vk-hidden');
      wsBtn.onclick = () => switchSidebar('files', d.workspace);
    } else {
      wsBtn.classList.add('vk-hidden');
    }

    const canRecall = Boolean(d.canRecall);
    $('btnRecall').classList.toggle('vk-hidden', !canRecall);
    $('recallRestartWrap').classList.toggle('vk-hidden', !canRecall);
    $('btnRecall').onclick = async () => {
      const btn = $('btnRecall');
      btn.disabled = true;
      try {
        const res = await apiFetch(`/api/sources/${encodeURIComponent(sourceId)}/recall`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Archive-Viewer-CSRF': '1' },
          body: JSON.stringify({ id: d.id, restart: $('chkRecallRestart').checked }),
        });
        const j = await res.json();
        if (!j.ok) throw new Error(j.error || 'Recall failed');
        btn.classList.add('vk-hidden');
        showToast(`Recalled ${j.sessionId || d.id}`);
        refreshHealth();
      } catch (e) {
        if (!e?.isAuth) showToast(e.message);
      } finally {
        btn.disabled = false;
      }
    };

    $('btnCopyId').onclick = () => {
      navigator.clipboard?.writeText(d.id);
      showToast(t('copiedId'));
    };
    $('btnExport').onclick = () => {
      global.location.href = `/api/sources/${encodeURIComponent(sourceId)}/sessions/${encodeURIComponent(sid)}/export.md`;
    };

    const box = $('messages');
    const msgs = d.messages || [];
    renderOutline(msgs);
    if (!msgs.length) {
      box.innerHTML = `<div class="empty">${esc(t('noSessions'))}</div>`;
      return;
    }

    const baseDir = d.workspace && (d.workspace.startsWith('/') || /^[A-Za-z]:[\\/]/.test(d.workspace)) ? d.workspace : '';
    box.innerHTML = msgs.map((m, idx) => {
      const rendered = global.ViewerKit.renderMarkdownHtml(m.text, {
        breaks: sourceId === 't3',
        baseDir,
        highlightQuery: state.q,
        isRegex: state.regex,
      });
      return `
        <article class="msg vk-readable-center ${m.role === 'user' ? 'user' : 'assistant'}" data-msg-idx="${idx}">
          <div class="msg-head">
            <span class="msg-role">${esc(m.role)}</span>
            <span>${esc((m.createdAt || '').replace('T', ' ').replace('Z', ' UTC'))}</span>
          </div>
          <div class="msg-body vk-md">${rendered.html}</div>
        </article>
      `;
    }).join('');

    global.ViewerKit.bindContainerInteractions(box, (fp, ln) => openFile(fp, ln, true), showToast, {
      onOpenThread: tid => openT3Thread(tid),
    });
    global.ViewerKit.renderMermaidIn(box);
    box.scrollTop = 0;
    if (state.showInFind && $('inFindInp').value.trim()) runInSessionFind();
  }

  /* ---------------- Quick File Opener (Ctrl+K / Ctrl+P) & Shortcuts Modal ---------------- */

  async function openQuickFileModal() {
    if ($('aavQuickOpen')) return;
    let roots = [];
    try {
      const r = await apiFetch('/api/fs/roots');
      const j = await r.json();
      roots = j.roots || [];
    } catch (e) {
      if (e?.isAuth) return;
    }

    const wrap = document.createElement('div');
    wrap.id = 'aavQuickOpen';
    wrap.className = 'vk-modal-backdrop';
    wrap.innerHTML = `
      <div class="vk-modal" role="dialog" aria-modal="true" aria-label="${esc(t('quickOpenTitle'))}" style="max-width:620px">
        <h3>${esc(t('quickOpenTitle'))}</h3>
        <div class="vk-field" style="display:flex;gap:6px">
          <select id="qopenRoot" aria-label="${esc(t('vkSelectRootTitle'))}" style="width:180px;flex-shrink:0">
            ${roots.map(rt => `<option value="${esc(rt.path)}">${esc(rt.label)}</option>`).join('')}
          </select>
          <input id="qopenInp" type="text" spellcheck="false" aria-label="${esc(t('quickOpenPlaceholder'))}" placeholder="${esc(t('quickOpenPlaceholder'))}" autocomplete="off" />
        </div>
        <div class="aav-qopen-list" id="qopenList" role="listbox"><div class="empty" style="padding:18px">…</div></div>
      </div>
    `;
    document.body.appendChild(wrap);
    wrap.addEventListener('click', ev => { if (ev.target === wrap) wrap.remove(); });

    let items = [];
    let activeIdx = 0;
    let timer = null;
    let qSeq = 0;

    function drawList() {
      const box = $('qopenList');
      if (!items.length) {
        box.innerHTML = `<div class="empty" style="padding:18px">${esc(t('noResults'))}</div>`;
        return;
      }
      box.innerHTML = items.slice(0, 60).map((it, idx) => `
        <div class="aav-qopen-row ${idx === activeIdx ? 'active' : ''}" role="option" aria-selected="${idx === activeIdx ? 'true' : 'false'}" data-idx="${idx}">
          <span>${esc(it.name)}</span>
          <span class="aav-qopen-path">${esc(it.relPath || it.path)}</span>
        </div>
      `).join('');
      box.querySelectorAll('.aav-qopen-row').forEach(row => {
        row.addEventListener('click', () => {
          const hit = items[Number(row.dataset.idx)];
          if (hit) {
            wrap.remove();
            openFile(hit.path, 1, Boolean(state.lastSession));
          }
        });
      });
    }

    async function queryFiles() {
      const mySeq = ++qSeq;
      const rootPath = $('qopenRoot').value;
      if (!rootPath) { items = []; drawList(); return; }
      const filter = $('qopenInp').value.trim();
      const qs = new URLSearchParams({ path: rootPath });
      if (filter) qs.set('filter', filter);
      try {
        const res = await apiFetch('/api/fs/tree?' + qs.toString());
        const data = await res.json();
        if (mySeq !== qSeq) return;
        items = (data.entries || []).filter(e => !e.isDir && !e.sensitive);
        activeIdx = 0;
        drawList();
      } catch {}
    }

    $('qopenRoot').addEventListener('change', queryFiles);
    $('qopenInp').addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(queryFiles, 160);
    });
    $('qopenInp').addEventListener('keydown', ev => {
      if (ev.key === 'Escape') { wrap.remove(); return; }
      if (ev.key === 'ArrowDown') { ev.preventDefault(); activeIdx = Math.min(Math.max(0, items.length - 1), activeIdx + 1); drawList(); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); activeIdx = Math.max(0, activeIdx - 1); drawList(); }
      else if (ev.key === 'Enter' && items[activeIdx]) {
        ev.preventDefault();
        const hit = items[activeIdx];
        wrap.remove();
        openFile(hit.path, 1, Boolean(state.lastSession));
      }
    });
    $('qopenInp').focus();
    queryFiles();
  }

  function openShortcutsModal() {
    if ($('aavShortcutsModal')) return;
    const isZh = global.AppI18n.getLang() === 'zh';
    const rows = isZh ? [
      ['/', '聚焦顶部搜索框'],
      ['Ctrl / Cmd + K', '快速打开工作区文件'],
      ['Ctrl / Cmd + Shift + F', '当前会话内查找关键词'],
      ['Ctrl / Cmd + F', '右侧文件抽屉内查找（抽屉打开时）'],
      ['[ 或 ]', '折叠 / 展开左侧边栏'],
      ['F1', '打开内置帮助文档与章节导航'],
      ['Esc', '依次关闭弹窗 / 大纲 / 会话内查找 / 文件抽屉'],
      ['?', '打开本快捷键说明'],
    ] : [
      ['/', 'Focus main search box'],
      ['Ctrl / Cmd + K', 'Quick Open workspace file'],
      ['Ctrl / Cmd + Shift + F', 'Find inside current session / help doc'],
      ['Ctrl / Cmd + F', 'Find inside file drawer (when open)'],
      ['[ or ]', 'Toggle sidebar'],
      ['F1', 'Open built-in User Manual & navigation'],
      ['Esc', 'Close modal / outline / find bar / file drawer'],
      ['?', 'Show keyboard shortcuts'],
    ];
    const wrap = document.createElement('div');
    wrap.id = 'aavShortcutsModal';
    wrap.className = 'vk-modal-backdrop';
    wrap.innerHTML = `
      <div class="vk-modal" role="dialog" aria-modal="true" aria-label="${esc(t('shortcutsTitle'))}">
        <h3>${esc(t('shortcutsTitle'))}</h3>
        <div class="aav-kbd-grid">
          ${rows.map(([k, desc]) => `<kbd class="aav-kbd">${esc(k)}</kbd><span>${esc(desc)}</span>`).join('')}
        </div>
        <div class="vk-modal-foot">
          <button class="vk-btn" id="aavKbManual" type="button">${esc(t('openManualBtn'))}</button>
          <button class="vk-btn primary" id="aavKbClose" type="button">OK</button>
        </div>
      </div>
    `;
    document.body.appendChild(wrap);
    wrap.addEventListener('click', ev => { if (ev.target === wrap) wrap.remove(); });
    $('aavKbManual').addEventListener('click', () => { wrap.remove(); openHelpDoc('guide'); });
    $('aavKbClose').addEventListener('click', () => wrap.remove());
    $('aavKbClose').focus();
  }

  /* ---------------- MCP Search, 3-Way Compare & Inspector ---------------- */

  async function runMcpSearch() {
    const q = $('q').value.trim();
    if (!q) return;
    const seq = ++listReqSeq;
    const mode = $('mcpMode').value;
    const scope = $('mcpScope').value;
    $('statusLine').textContent = t('loading');
    try {
      const r = await apiFetch(`/api/mcp/search?q=${encodeURIComponent(q)}&mode=${encodeURIComponent(mode)}&scope=${encodeURIComponent(scope)}&max_results=20`);
      const j = await readApiJson(r);
      if (seq !== listReqSeq) return;
      state.mcpHits = j.hits || [];
      state.mcpTrace = j;
      $('statusLine').textContent = `${j.toolName} · ${state.mcpHits.length} hits · ${j.elapsedMs} ms`;
      renderMcpList(state.mcpHits);
    } catch (err) {
      if (seq !== listReqSeq || err?.isAuth) return;
      const msg = err instanceof Error ? err.message : String(err);
      state.mcpHits = [];
      $('statusLine').textContent = t('statusError', { err: msg });
      $('list').innerHTML = `<div class="aav-err-banner"><strong>${esc(t('queryErrorTitle'))} (MCP)</strong><div>${esc(msg)}</div></div>`;
      showToast(msg);
    }
  }

  function renderMcpList(hits) {
    const listEl = $('list');
    if (!hits.length) {
      listEl.innerHTML = `<div class="empty">${esc(t('noResults'))}</div>`;
      return;
    }
    listEl.innerHTML = hits.map((h, i) => `
      <div class="item" data-midx="${i}" role="button" tabindex="0">
        <div class="item-title">#${i + 1} ${esc(h.title || h.path)}</div>
        <div class="item-meta">
          <span class="badge">${esc(h.repo)}</span>
          ${h.scoreInfo ? `<span>${esc(h.scoreInfo)}</span>` : ''}
        </div>
        ${h.snippet ? `<div class="item-snip">${esc(h.snippet)}</div>` : ''}
      </div>
    `).join('');
    listEl.querySelectorAll('.item').forEach(el => {
      el.addEventListener('click', () => openMcpDoc(hits[Number(el.dataset.midx)]));
    });
  }

  function renderMarkdownDocumentInViewer(markdownText) {
    const box = $('messages');
    const rendered = global.ViewerKit.renderMarkdownHtml(markdownText, { breaks: false });
    box.innerHTML = `<article class="msg vk-readable-center"><div class="msg-body vk-md">${rendered.html}</div></article>`;
    global.ViewerKit.bindContainerInteractions(box, (fp, ln) => openFile(fp, ln, true), showToast, {
      onOpenThread: tid => openT3Thread(tid),
    });
    global.ViewerKit.renderMermaidIn(box);
  }

  async function openMcpDoc(hit) {
    if (!hit) return;
    const viewSeq = ++mainViewReqSeq;
    setHelpModeUI(null);
    state.lastSession = null;
    updateStarButton();
    setOutlineVisible(false);
    $('viewerHead').classList.remove('vk-hidden');
    $('vTitle').textContent = hit.title || hit.path;
    $('vSub').textContent = `[${hit.repo}] ${hit.path}`;
    $('btnBrowseWs').classList.add('vk-hidden');
    $('btnRecall').classList.add('vk-hidden');
    $('recallRestartWrap').classList.add('vk-hidden');
    $('btnOutline').classList.add('vk-hidden');
    $('btnCopyId').classList.add('vk-hidden');
    $('btnExport').classList.add('vk-hidden');
    const box = $('messages');

    if (hit.inlineMarkdown && hit.path === 'mcp-response.md') {
      renderMarkdownDocumentInViewer(hit.inlineMarkdown);
      return;
    }

    box.innerHTML = `<div class="empty">${esc(t('loading'))}</div>`;
    try {
      const qs = new URLSearchParams({ repo: hit.repo || '', path: hit.path || '' });
      if (hit.uri) qs.set('uri', hit.uri);
      if (hit.normSid) qs.set('sid', hit.normSid);
      const r = await apiFetch('/api/mcp/doc?' + qs.toString());
      const j = await r.json();
      if (viewSeq !== mainViewReqSeq) return;
      if (!j.ok) throw new Error(j.error || 'Failed to read doc');
      renderMarkdownDocumentInViewer(j.markdown);
    } catch (e) {
      if (viewSeq !== mainViewReqSeq || e?.isAuth) return;
      if (hit.inlineMarkdown) {
        renderMarkdownDocumentInViewer(hit.inlineMarkdown);
        return;
      }
      box.innerHTML = `<div class="empty" style="color:var(--danger)">${esc(e.message)}</div>`;
    }
  }

  async function runCompare() {
    const q = $('q').value.trim();
    if (!q) return showToast('Enter a search query first');
    const viewSeq = ++mainViewReqSeq;
    const scope = $('mcpScope').value;
    const btn = $('btnCompare');
    btn.disabled = true;
    try {
      const r = await apiFetch(`/api/mcp/compare?q=${encodeURIComponent(q)}&scope=${encodeURIComponent(scope)}&max_results=15`);
      const data = await r.json();
      if (viewSeq !== mainViewReqSeq) return;
      if (!data.ok) throw new Error(data.error || 'Compare failed');
      setHelpModeUI(null);
      state.lastSession = null;
      updateStarButton();
      setOutlineVisible(false);
      $('viewerHead').classList.remove('vk-hidden');
      $('btnBrowseWs').classList.add('vk-hidden');
      $('btnRecall').classList.add('vk-hidden');
      $('recallRestartWrap').classList.add('vk-hidden');
      $('btnOutline').classList.add('vk-hidden');
      $('btnInFind').classList.add('vk-hidden');
      $('btnCopyId').classList.add('vk-hidden');
      $('btnExport').classList.add('vk-hidden');
      $('vTitle').textContent = `⚖️ 3-Way Hybrid RRF Comparison: "${q}"`;
      $('vSub').textContent = `FTS5 ${data.timings.docs}ms | Vector ${data.timings.semantic}ms | Hybrid ${data.timings.hybrid}ms`;
      const diagBadge = d => {
        if (d === 'both_overlap') return '<span class="pill hot">both_overlap</span>';
        if (d === 'semantic_rescue') return '<span class="pill purp">semantic_rescue</span>';
        if (d === 'lexical_rescue') return '<span class="pill cold">lexical_rescue</span>';
        return `<span class="pill vec">${esc(d)}</span>`;
      };
      const rowsHtml = (data.rows || []).map((row, i) => {
        const fmtR = (rk, sc) => rk ? `#${rk}${sc ? `<div style="font-size:10px;color:var(--muted)">${esc(sc)}</div>` : ''}` : '—';
        return `<tr data-cidx="${i}" tabindex="0" role="button">
          <td class="rank-cell">${fmtR(row.ranks.hybrid, row.scores.hybrid)}</td>
          <td class="rank-cell">${fmtR(row.ranks.docs, row.scores.docs)}</td>
          <td class="rank-cell">${fmtR(row.ranks.semantic, row.scores.semantic)}</td>
          <td>${diagBadge(row.diagnosis)}</td>
          <td><div style="font-weight:600">${esc(row.title || row.path)}</div><div style="font-size:11px;color:var(--muted)">[${esc(row.repo)}] ${esc(row.path)}</div></td>
        </tr>`;
      }).join('');
      const box = $('messages');
      box.innerHTML = `<table class="cmp-table"><thead><tr><th>Hybrid</th><th>FTS5</th><th>Vector</th><th>Diagnosis</th><th>Document</th></tr></thead><tbody>${rowsHtml}</tbody></table>`;
      box.querySelectorAll('tr[data-cidx]').forEach(tr => {
        tr.addEventListener('click', () => openMcpDoc(data.rows[Number(tr.dataset.cidx)]));
      });
    } catch (e) {
      if (!e?.isAuth) showToast(e.message);
    } finally {
      btn.disabled = false;
    }
  }

  function openInspector() {
    mainViewReqSeq++;
    const mcp = state.health?.mcp || {};
    const tools = mcp.allowedTools || [];
    setHelpModeUI(null);
    state.lastSession = null;
    updateStarButton();
    setOutlineVisible(false);
    $('viewerHead').classList.remove('vk-hidden');
    $('btnBrowseWs').classList.add('vk-hidden');
    $('btnRecall').classList.add('vk-hidden');
    $('recallRestartWrap').classList.add('vk-hidden');
    $('btnOutline').classList.add('vk-hidden');
    $('btnInFind').classList.add('vk-hidden');
    $('btnCopyId').classList.add('vk-hidden');
    $('btnExport').classList.add('vk-hidden');
    $('vTitle').textContent = '🔬 MCP JSON-RPC Inspector';
    $('vSub').textContent = `Transport: ${mcp.transport || 'stdio'} · Profile: ${mcp.profile || '-'} · tools/list: ${mcp.toolsListSupported ? 'supported' : 'guarded'}`;
    const qVal = $('q').value.trim() || 'archive';
    const box = $('messages');
    box.innerHTML = `
      <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-start">
        <select id="dbgToolSel" aria-label="MCP tool">${tools.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('')}</select>
        <textarea id="dbgArgsTxt" aria-label="MCP JSON arguments" spellcheck="false" rows="4" style="flex:1;min-width:260px;font-family:var(--mono)">${esc(JSON.stringify({ query: qVal, max_results: 5 }, null, 2))}</textarea>
        <button class="primary" id="dbgRunBtn" type="button">▶ tools/call</button>
      </div>
      <div id="dbgOut"></div>
    `;
    $('dbgRunBtn').addEventListener('click', async () => {
      let args;
      try { args = JSON.parse($('dbgArgsTxt').value || '{}'); } catch (e) { return showToast(e.message); }
      const r = await apiFetch('/api/mcp/call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Archive-Viewer-CSRF': '1' },
        body: JSON.stringify({ name: $('dbgToolSel').value, arguments: args }),
      });
      const j = await r.json();
      if (!r.ok || !j.ok) {
        const traceBoxes = j?.requestPayload
          ? `<div class="insp-grid">
              <div class="insp-box"><h4>Request (${esc(j.elapsedMs || 0)} ms)</h4><pre>${esc(JSON.stringify(j.requestPayload, null, 2))}</pre></div>
              <div class="insp-box"><h4>Tool Error Output</h4><pre>${esc(j.rawText || j.error || '(error)')}</pre></div>
            </div>`
          : '';
        $('dbgOut').innerHTML = `<div class="aav-err-banner"><strong>MCP Error</strong><div>${esc(j?.error || `HTTP ${r.status}`)}</div></div>` + traceBoxes;
        return;
      }
      $('dbgOut').innerHTML = `
        <div class="insp-grid">
          <div class="insp-box"><h4>Request (${esc(j.elapsedMs)} ms)</h4><pre>${esc(JSON.stringify(j.requestPayload, null, 2))}</pre></div>
          <div class="insp-box"><h4>Raw Output</h4><pre>${esc(j.rawText || '(empty)')}</pre></div>
        </div>
      `;
    });
  }

  function triggerSearch() {
    state.q = $('q').value.trim();
    state.role = $('role').value;
    state.regex = $('regex').checked;
    state.datePreset = $('dateRange').value;
    state.since = $('dateSince').value;
    state.until = $('dateUntil').value;
    switchSidebar('sessions');
    if (state.activeSource === '__addon__') {
      if (state.sources.length > 1) selectSource('__all__');
      else if (state.sources.length === 1) selectSource(state.sources[0].id);
      return;
    }
    if (state.activeSource === '__mcp__') runMcpSearch();
    else if (state.activeSource === '__all__') loadCrossSourceList();
    else if (state.activeSource === '__starred__') renderStarredList();
    else loadList();
  }

  function updateHealthBadge(j) {
    const badge = $('healthBadge');
    const sources = j.sources || [];
    const total = sources.reduce((a, b) => a + (b.count || 0), 0);
    const li = j.localIndex || {};
    const indexDegraded = Boolean(li.enabled && !li.available);
    const hasWarnings =
      indexDegraded ||
      Boolean(j.mcp?.lastError) ||
      sources.some(s => {
        const idxSrc = li.sources?.[s.id];
        return (
          Boolean(s.error) ||
          (s.skippedCount || 0) > 0 ||
          (s.recentErrors && s.recentErrors.length > 0) ||
          (idxSrc?.skipped || 0) > 0 ||
          (idxSrc?.recentErrors && idxSrc.recentErrors.length > 0)
        );
      });
    badge.className = 'badge badge-btn' + (hasWarnings ? ' warn' : j.mcp?.ready ? ' ok' : '');
    badge.title = t('healthBadgeTitle');
    badge.setAttribute('aria-label', t('healthBadgeTitle'));
    badge.textContent =
      (hasWarnings ? '⚠ ' : '') +
      `${total} items` +
      (j.mcp?.configured ? ` · ${j.mcp.ready ? t('mcpOnline') : t('mcpStandby')}` : '');
  }

  function fmtStatusTime(iso) {
    if (!iso || iso === '—') return '—';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
  }

  function renderStatusModalContent(modalBody, j, refreshError = '') {
    const li = j?.localIndex || {};
    const fts5 = j?.sqliteFts5 || {};
    const sources = j?.sources || [];
    const idxState = !li.enabled
      ? t('statusIndexDisabled')
      : li.available
        ? t('statusIndexActive')
        : t('statusIndexDegraded');
    const fts5Known = fts5.ok !== undefined || li.fts5Supported !== undefined;
    const fts5Text = !fts5Known
      ? t('statusUnknown')
      : (fts5.ok === false || li.fts5Supported === false)
        ? t('statusUnavail')
        : t('statusAvail');
    const warnings = [];
    if (li.degradedReason) warnings.push(`[local-index] ${li.degradedReason}`);
    for (const s of sources) {
      if (s.error) warnings.push(`[${s.id}] ${s.error}`);
      for (const e of s.recentErrors || []) warnings.push(`[${s.id}] ${e}`);
      const idxSrc = li.sources?.[s.id];
      for (const e of idxSrc?.recentErrors || []) warnings.push(`[index:${s.id}] ${e}`);
    }
    if (j?.mcp?.lastError) warnings.push(`[mcp] ${j.mcp.lastError}`);

    const srcRows = sources
      .map(s => {
        const idxSrc = li.sources?.[s.id];
        const skipped = Number(s.skippedCount || 0) + Number(idxSrc?.skipped || 0);
        const lastTs = idxSrc?.lastSyncAt || s.lastScanAt || '—';
        return `<tr>
          <td>${esc(s.label || s.id)}</td>
          <td>${esc(String(s.count ?? 0))}${s.truncated ? ' ⚠' : ''}</td>
          <td>${skipped > 0 ? `<span style="color:var(--warn)">${esc(String(skipped))}</span>` : '0'}</td>
          <td style="font-family:var(--mono);font-size:11px">${esc(fmtStatusTime(lastTs))}</td>
        </tr>`;
      })
      .join('');

    const refreshBanner = refreshError
      ? `<div class="aav-status-err" style="margin-bottom:10px">${esc(t('statusRefreshFailed'))}: ${esc(refreshError)}</div>`
      : '';

    modalBody.innerHTML = `
      ${refreshBanner}
      <div class="aav-status-sec" style="margin-top:0;padding-top:0;border-top:none">
        <h4>${esc(t('statusIndexTitle'))}</h4>
        <div class="aav-status-kv">
          <span class="k">${esc(t('statusIndexState'))}</span><span class="v">${esc(idxState)}</span>
          <span class="k">${esc(t('statusFts5'))}</span><span class="v">${esc(fts5Text)}</span>
          <span class="k">${esc(t('statusIndexedDocs'))}</span><span class="v">${esc(String(li.indexedDocs ?? 0))}</span>
          <span class="k">${esc(t('statusLastSync'))}</span><span class="v">${esc(li.lastSyncAt ? fmtStatusTime(li.lastSyncAt) : t('statusNeverSynced'))}</span>
        </div>
        ${li.degradedReason ? `<div class="aav-status-warn">${esc(t('statusDegradedReason'))}: ${esc(li.degradedReason)}</div>` : ''}
      </div>
      <div class="aav-status-sec">
        <h4>${esc(t('statusSourcesTitle'))}</h4>
        <table class="aav-status-tbl">
          <thead><tr>
            <th>${esc(t('statusColSource'))}</th>
            <th>${esc(t('statusColItems'))}</th>
            <th>${esc(t('statusColSkipped'))}</th>
            <th>${esc(t('statusColLastScan'))}</th>
          </tr></thead>
          <tbody>${srcRows || '<tr><td colspan="4">—</td></tr>'}</tbody>
        </table>
      </div>
      <div class="aav-status-sec">
        <h4>${esc(t('statusRecentWarnings'))}</h4>
        ${warnings.length
          ? warnings.map(w => `<div class="aav-status-err">${esc(w)}</div>`).join('')
          : `<div style="font-size:12px;color:var(--muted)">${esc(t('statusNoWarnings'))}</div>`}
      </div>
    `;
  }

  async function openStatusModal() {
    if ($('aavStatusModal')) return;
    const wrap = document.createElement('div');
    wrap.id = 'aavStatusModal';
    wrap.className = 'vk-modal-backdrop';
    wrap.innerHTML = `
      <div class="vk-modal aav-status-modal" role="dialog" aria-modal="true" aria-label="${esc(t('statusModalTitle'))}">
        <h3>${esc(t('statusModalTitle'))}</h3>
        <div id="aavStatusBody"></div>
        <div class="vk-modal-foot">
          <button class="vk-btn" id="aavStatusRefresh" type="button">${esc(t('statusRefresh'))}</button>
          <button class="vk-btn primary" id="aavStatusClose" type="button">${esc(t('statusClose'))}</button>
        </div>
      </div>
    `;
    document.body.appendChild(wrap);
    const bodyEl = $('aavStatusBody');
    if (state.health) renderStatusModalContent(bodyEl, state.health);

    let modalReqSeq = 0;
    const doRefresh = async () => {
      const reqId = ++modalReqSeq;
      try {
        await refreshHealth();
        if (reqId !== modalReqSeq || !wrap.isConnected) return;
        if (state.health) renderStatusModalContent(bodyEl, state.health);
      } catch (e) {
        if (reqId !== modalReqSeq || !wrap.isConnected) return;
        if (!e?.isAuth) {
          const msg = e instanceof Error ? e.message : String(e);
          renderStatusModalContent(bodyEl, state.health || {}, msg);
          showToast(msg);
        }
      }
    };
    $('aavStatusRefresh').addEventListener('click', doRefresh);
    $('aavStatusClose').addEventListener('click', () => wrap.remove());
    wrap.addEventListener('click', ev => { if (ev.target === wrap) wrap.remove(); });
    $('aavStatusClose')?.focus?.();
    doRefresh();
  }

  async function refreshHealth() {
    const seq = ++healthReqSeq;
    const r = await apiFetch('/api/health');
    const j = await readApiJson(r);
    if (seq !== healthReqSeq) return;
    state.health = j;
    updateHealthBadge(j);
    renderSourceBar();
    syncToolbarControls();
  }

  async function hotReloadAll({ silentToast = false } = {}) {
    const btn = $('btnReload');
    btn.disabled = true;
    try {
      const r = await apiFetch('/api/admin/reload', {
        method: 'POST',
        headers: { 'X-Archive-Viewer-CSRF': '1' },
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'Reload failed');
      state.health = j;
      const srcRes = await apiFetch('/api/sources');
      state.sources = (await srcRes.json()).sources || [];
      updateHealthBadge(j);
      await global.ViewerKit.preloadRoots();
      if (fileBrowser) await fileBrowser.loadRoots();
      renderSourceBar();
      syncToolbarControls();
      if (state.activeSource === '__all__') await loadCrossSourceList();
      else if (state.activeSource === '__starred__') renderStarredList();
      else if (state.activeSource && !['__mcp__', '__addon__'].includes(state.activeSource)) {
        await loadGroups();
        await loadList();
      }
      if (!silentToast) showToast(t('reloaded'));
    } catch (e) {
      if (!e?.isAuth) showToast(e.message);
    } finally {
      btn.disabled = false;
    }
  }

  async function bootstrap() {
    loadBookmarks();
    const [healthRes, srcRes] = await Promise.all([apiFetch('/api/health'), apiFetch('/api/sources')]);
    state.health = await healthRes.json();
    state.sources = (await srcRes.json()).sources || [];
    await global.ViewerKit.preloadRoots();
    updateHealthBadge(state.health);

    const urlP = global.ViewerKit.getUrlParams();
    const urlSrc = urlP.get('source');
    const urlSid = urlP.get('session');
    const urlSessionSrc = urlP.get('sessionSource');
    const urlFile = urlP.get('file');
    const urlDoc = (urlP.get('doc') || '').trim().toLowerCase();
    const hasHelpDoc = ['guide', 'manual', 'readme'].includes(urlDoc);
    const urlLine = Number(urlP.get('line') || '1') || 1;

    const validSpecial = ['__all__', '__starred__', '__mcp__', '__addon__'];
    const hasSource = id => Boolean(id && state.sources.some(s => s.id === id));
    const initialSrc =
      (urlSrc && (hasSource(urlSrc) || validSpecial.includes(urlSrc)) && urlSrc) ||
      (hasSource(urlSessionSrc) && urlSessionSrc) ||
      state.sources[0]?.id ||
      (state.health.mcp?.configured ? '__mcp__' : '');

    if (initialSrc) {
      await selectSource(initialSrc);
      if (hasHelpDoc) {
        await openHelpDoc(urlDoc, global.location?.hash || '');
      } else if (urlSid) {
        let targetSessionSrc = '';
        if (hasSource(urlSessionSrc)) {
          targetSessionSrc = urlSessionSrc;
        } else if (hasSource(initialSrc)) {
          targetSessionSrc = initialSrc;
        } else if (initialSrc === '__starred__') {
          const bm = state.bookmarks.find(b => b.id === urlSid && hasSource(b.source));
          if (bm) targetSessionSrc = bm.source;
        } else if (initialSrc === '__all__') {
          const domCard = Array.from(document.querySelectorAll('#list .item')).find(el => el.dataset.id === urlSid);
          if (domCard && hasSource(domCard.dataset.src)) targetSessionSrc = domCard.dataset.src;
        }
        if (targetSessionSrc) {
          await openSession(targetSessionSrc, urlSid);
        }
      }
    } else {
      renderSourceBar();
      syncToolbarControls();
      $('list').innerHTML = `<div class="empty">${esc(t('noSources'))}</div>`;
      if (hasHelpDoc) {
        await openHelpDoc(urlDoc, global.location?.hash || '');
      }
    }
    if (urlFile) workbench.openFile(urlFile, { line: urlLine, split: Boolean(urlSid || hasHelpDoc) });
  }

  /* ---------------- Event Bindings & Keyboard Shortcuts ---------------- */

  const themeCtrl = global.ViewerKit.initThemeToggle($('btnToggleTheme'));
  const sidebarCtrl = global.ViewerKit.initSidebarToggle({
    button: $('btnToggleSidebar'),
    layoutEl: $('mainLayout'),
    bindShortcut: false,
  });
  const readerCtrl = global.ViewerKit.initReaderControls({
    fontDownBtn: $('btnFontDown'),
    fontUpBtn: $('btnFontUp'),
    widthBtn: $('btnWidth'),
  });

  bindKeyboardActivate($('list'), '.item');
  bindKeyboardActivate($('groupBar'), '.pill');
  bindKeyboardActivate($('outlineList'), '.aav-outline-item');
  bindKeyboardActivate($('messages'), 'tr[data-cidx]');

  document.querySelectorAll('.side-tab').forEach(el => {
    el.addEventListener('click', () => switchSidebar(el.dataset.side));
  });
  $('btnSearch').addEventListener('click', triggerSearch);
  $('q').addEventListener('keydown', e => { if (e.key === 'Enter') triggerSearch(); });
  $('role').addEventListener('change', triggerSearch);
  $('regex').addEventListener('change', triggerSearch);
  $('dateRange').addEventListener('change', () => {
    state.datePreset = $('dateRange').value;
    syncToolbarControls();
    if (state.datePreset !== 'custom') triggerSearch();
  });
  $('dateSince').addEventListener('change', triggerSearch);
  $('dateUntil').addEventListener('change', triggerSearch);

  $('btnReset').addEventListener('click', () => {
    $('q').value = '';
    $('role').value = '';
    $('regex').checked = false;
    $('dateRange').value = '';
    $('dateSince').value = '';
    $('dateUntil').value = '';
    state.q = ''; state.role = ''; state.regex = false;
    state.datePreset = ''; state.since = ''; state.until = '';
    syncToolbarControls();
    if (state.activeSource === '__all__') loadCrossSourceList();
    else if (state.activeSource === '__starred__') renderStarredList();
    else if (!['__mcp__', '__addon__'].includes(state.activeSource)) loadList();
  });

  $('btnCompare').addEventListener('click', runCompare);
  $('btnInspector').addEventListener('click', openInspector);
  $('btnReload').addEventListener('click', () => hotReloadAll());
  $('healthBadge').addEventListener('click', openStatusModal);
  $('btnShortcuts').addEventListener('click', openShortcutsModal);
  $('btnHelp').addEventListener('click', () => {
    if (state.viewingHelp && state.prevSessionRef) {
      const ref = state.prevSessionRef;
      state.prevSessionRef = null;
      openSession(ref.source, ref.id);
    } else {
      openHelpDoc('guide');
    }
  });
  $('btnHelpGuide').addEventListener('click', () => openHelpDoc('guide'));
  $('btnHelpManual').addEventListener('click', () => openHelpDoc('manual'));
  $('btnHelpReadme').addEventListener('click', () => openHelpDoc('readme'));
  $('btnHelpBack').addEventListener('click', () => {
    if (state.prevSessionRef) {
      const ref = state.prevSessionRef;
      state.prevSessionRef = null;
      openSession(ref.source, ref.id);
    }
  });
  $('btnStar').addEventListener('click', () => toggleStar(state.lastSession));
  $('btnOutline').addEventListener('click', () => setOutlineVisible(!state.showOutline));
  $('outlineClose').addEventListener('click', () => setOutlineVisible(false));
  $('btnInFind').addEventListener('click', () => setInFindVisible(!state.showInFind));
  $('inFindClose').addEventListener('click', () => setInFindVisible(false));
  $('inFindInp').addEventListener('input', runInSessionFind);
  $('inFindInp').addEventListener('keydown', ev => {
    if (ev.key === 'Enter') { ev.preventDefault(); focusInFindHit(ev.shiftKey ? -1 : 1); }
    else if (ev.key === 'Escape') setInFindVisible(false);
  });
  $('inFindNext').addEventListener('click', () => focusInFindHit(1));
  $('inFindPrev').addEventListener('click', () => focusInFindHit(-1));

  $('btnEditorCfg').addEventListener('click', () => {
    global.ViewerKit.openSettingsModal(() => showToast(t('editorSaved')));
  });
  $('btnLang').addEventListener('click', () => {
    global.AppI18n.toggle();
    applyI18nLabels();
    themeCtrl?.refreshLabels?.();
    sidebarCtrl?.refreshLabels?.();
    readerCtrl?.refreshLabels?.();
    workbench?.refreshLabels?.();
    fileBrowser?.refreshLabels?.();
    if (state.health) updateHealthBadge(state.health);
    renderSourceBar();
    if (state.activeSource === '__addon__') {
      if (!state.viewingHelp) openAddonOnboarding();
    }
    else if (state.activeSource === '__all__') loadCrossSourceList();
    else if (state.activeSource === '__starred__') renderStarredList();
    else if (state.activeSource && state.activeSource !== '__mcp__') {
      loadGroups();
      loadList();
    }
  });

  document.addEventListener('keydown', ev => {
    const tag = (ev.target?.tagName || '').toLowerCase();
    const isInput = tag === 'input' || tag === 'textarea' || tag === 'select' || ev.target?.isContentEditable;

    if ((ev.ctrlKey || ev.metaKey) && (ev.key.toLowerCase() === 'k' || ev.key.toLowerCase() === 'p')) {
      ev.preventDefault();
      openQuickFileModal();
      return;
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === 'f') {
      if (state.lastSession || state.viewingHelp) {
        ev.preventDefault();
        setInFindVisible(true);
      }
      return;
    }
    if (ev.key === 'F1') {
      ev.preventDefault();
      openHelpDoc('guide');
      return;
    }
    if (ev.key === 'Escape') {
      const sm = $('vkSettingsModal');
      if (sm) { sm.remove(); return; }
      const qm = $('aavQuickOpen');
      if (qm) { qm.remove(); return; }
      const km = $('aavShortcutsModal');
      if (km) { km.remove(); return; }
      const stm = $('aavStatusModal');
      if (stm) { stm.remove(); return; }
      const am = $('aavAuthModal');
      if (am) { am.remove(); return; }
      if (state.showInFind) { setInFindVisible(false); return; }
      if (state.showOutline) { setOutlineVisible(false); return; }
      if (workbench.isOpen()) { workbench.closeDrawer(); return; }
      return;
    }
    if (isInput || ev.ctrlKey || ev.metaKey || ev.altKey) return;

    if (ev.key === '/') {
      ev.preventDefault();
      $('q').focus();
      $('q').select();
    } else if (ev.key === ']' || ev.key === '[') {
      ev.preventDefault();
      $('btnToggleSidebar').click();
    } else if (ev.key === '?') {
      ev.preventDefault();
      openShortcutsModal();
    }
  });

  bootstrap().catch(err => {
    if (err.message !== 'Authentication required') showToast(err.message);
  });
})(window);
