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
  const ACTIVE_COLLAPSED_KEY = 'aav_active_collapsed_v1';
  const EXPORT_OPTS_KEY = 'aav_export_opts_v1';
  const HIDE_SETTLED_KEY = 'aav_hide_settled_v1';
  const GROUP_BAR_MAX_H_KEY = 'aav_group_bar_max_h_v1';
  const DEFAULT_GROUP_BAR_MAX_H = 184;
  const MIN_GROUP_BAR_MAX_H = 48;
  const MCP_STANDBY_DELAYS_MS = [1500, 3000, 6000];

  const state = {
    health: null,
    sources: [],
    activeSource: '', // sourceId | '__all__' | '__starred__' | '__mcp__' | '__addon__'
    group: '',
    q: '',
    role: '',
    regex: false,
    hideSettled: false,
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
    listOffset: 0,
    listItems: [],
    listTotal: 0,
    listHasMore: false,
    loadingMore: false,
    activeTasks: [],
    activeTasksMap: new Map(),
    activePanelCollapsed: false,
    exportOpts: { frontmatter: true, timestamps: true },
  };

  function resetSingleSourcePagination() {
    state.listOffset = 0;
    state.listItems = [];
    state.listTotal = 0;
    state.listHasMore = false;
    state.loadingMore = false;
  }

  let fileBrowser = null;
  let filesInitialized = false;
  let listReqSeq = 0;
  let listRequest = null;

  function beginListRequest() {
    listRequest?.abort();
    listRequest = typeof AbortController === 'function' ? new AbortController() : null;
    return listRequest ? { signal: listRequest.signal } : undefined;
  }

  let mainViewReqSeq = 0;
  let renderedSessionViewSeq = 0;
  let groupReqSeq = 0;
  let groupRequest = null;
  let healthReqSeq = 0;
  let mcpStandbyTimer = null;
  let mcpStandbyAttempt = 0;
  let activePollReqSeq = 0;
  let activePollTimer = null;
  let activeTickTimer = null;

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
        settled: Boolean(detail.settled),
        settledAt: detail.settledAt || '',
        lastMessageAt: detail.lastMessageAt || '',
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

  /* ---------------- Browser Local Time & Date Range Helpers ---------------- */

  const MAX_EPOCH_MS = 8.64e15;

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function pad4Year(y) {
    return y < 0 ? `-${String(-y).padStart(4, '0')}` : String(y).padStart(4, '0');
  }

  function getDateCtor() {
    return global && typeof global.Date === 'function' ? global.Date : Date;
  }

  function makeLocalWallDate(DateCtor, y, moZero, da, hh, mm, ss, ms) {
    const dt = new DateCtor(2000, 0, 1, hh, mm, ss, ms);
    if (typeof dt.setFullYear === 'function') {
      dt.setFullYear(y, moZero, da);
    }
    return dt;
  }

  function localDayStartDate(DateCtor, y, moZero, da) {
    const d0 = makeLocalWallDate(DateCtor, y, moZero, da, 0, 0, 0, 0);
    for (const stepMin of [120, 90, 60, 30, 15]) {
      const prev = new DateCtor(d0.getTime() - stepMin * 60000);
      if (prev.getFullYear() === y && prev.getMonth() === moZero && prev.getDate() === da) {
        return prev;
      }
    }
    return d0;
  }

  function fmtBoundIso(DateCtor, dt) {
    const y = dt.getFullYear();
    const mo = dt.getMonth();
    const da = dt.getDate();
    const hh = dt.getHours();
    const mm = dt.getMinutes();
    const ss = dt.getSeconds();
    const ms = dt.getMilliseconds();
    const u = new DateCtor(0);
    if (typeof u.setUTCFullYear === 'function' && typeof u.setUTCHours === 'function') {
      u.setUTCFullYear(y, mo, da);
      u.setUTCHours(hh, mm, ss, ms);
      const diffMs = u.getTime() - dt.getTime();
      if (Number.isFinite(diffMs) && diffMs % 60000 === 0) {
        const offMin = diffMs / 60000;
        const sign = offMin >= 0 ? '+' : '-';
        const abs = Math.abs(offMin);
        return `${pad4Year(y)}-${pad2(mo + 1)}-${pad2(da)}T${pad2(hh)}:${pad2(mm)}:${pad2(ss)}.${String(ms).padStart(3, '0')}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
      }
    }
    return dt.toISOString();
  }

  function parseFlexibleTimestamp(input) {
    if (input === undefined || input === null || input === '' || input === '—') {
      return { kind: 'empty', date: null, ymd: '', raw: '' };
    }
    const DateCtor = getDateCtor();
    if (typeof input === 'object' && typeof input.getTime === 'function') {
      let ms = Number.NaN;
      try {
        ms = Number(input.getTime());
      } catch {
        return { kind: 'empty', date: null, ymd: '', raw: '' };
      }
      if (!Number.isFinite(ms) || Math.abs(ms) > MAX_EPOCH_MS) {
        return { kind: 'empty', date: null, ymd: '', raw: '' };
      }
      let rawStr = '';
      try {
        rawStr = typeof input.toISOString === 'function' ? String(input.toISOString()) : String(ms);
      } catch {
        rawStr = String(ms);
      }
      return { kind: 'instant', date: new DateCtor(ms), ymd: '', raw: rawStr };
    }
    if (typeof input === 'number') {
      if (!Number.isFinite(input) || Math.abs(input) > MAX_EPOCH_MS) {
        return { kind: 'empty', date: null, ymd: '', raw: '' };
      }
      const dt = new DateCtor(Math.round(input));
      return Number.isFinite(dt.getTime())
        ? { kind: 'instant', date: dt, ymd: '', raw: String(input) }
        : { kind: 'raw', date: null, ymd: '', raw: String(input) };
    }
    const s = String(input).trim();
    if (!s || s === '—') {
      return { kind: 'empty', date: null, ymd: '', raw: '' };
    }
    // 1. Bare calendar date YYYY-MM-DD -> preserve as date-only without timezone day shift (supports 0001..9999)
    const ymdMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (ymdMatch) {
      const y = Number(ymdMatch[1]);
      const mo = Number(ymdMatch[2]);
      const da = Number(ymdMatch[3]);
      const probe = new DateCtor(`${s}T00:00:00.000Z`);
      if (
        Number.isFinite(probe.getTime()) &&
        probe.getUTCFullYear() === y &&
        probe.getUTCMonth() === mo - 1 &&
        probe.getUTCDate() === da
      ) {
        return { kind: 'date-only', date: null, ymd: s, raw: s };
      }
      return { kind: 'raw', date: null, ymd: '', raw: s };
    }
    // 2. Pure digit strings: accept only 10-digit Unix seconds or 12..13-digit epoch ms
    if (/^\d+$/.test(s)) {
      if (s.length === 10 || s.length === 12 || s.length === 13) {
        const n = Number(s);
        const ms = s.length === 10 ? n * 1000 : n;
        if (Number.isFinite(ms) && ms > 0 && ms <= MAX_EPOCH_MS) {
          const dt = new DateCtor(ms);
          if (Number.isFinite(dt.getTime())) {
            return { kind: 'instant', date: dt, ymd: '', raw: s };
          }
        }
      }
      return { kind: 'raw', date: null, ymd: '', raw: s };
    }
    // 3. Re-parsed exported Markdown / SQLite explicit UTC strings ("YYYY-MM-DD HH:mm[:ss[.sss...]] UTC|GMT|Z")
    const utcMatch = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(?:UTC|GMT|Z)$/i);
    if (utcMatch) {
      const baseTime = utcMatch[2].replace(/\.(\d{3})\d+$/, '.$1');
      const timePart = baseTime.length === 5 ? `${baseTime}:00` : baseTime;
      const dt = new DateCtor(`${utcMatch[1]}T${timePart}Z`);
      if (Number.isFinite(dt.getTime())) {
        return { kind: 'instant', date: dt, ymd: '', raw: s };
      }
    }
    // 4. Standard ISO-8601 / RFC2822 strings (guard against V8 Date.parse('Step 1') -> 2001-01-01 quirk)
    const looksLikeDatetime =
      /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s) ||
      /\b\d{4}\b.*\b\d{1,2}:\d{2}\b|\b\d{1,2}:\d{2}\b.*\b\d{4}\b/.test(s);
    if (looksLikeDatetime) {
      const normIso = s.replace(/(\d{2}:\d{2}:\d{2}\.\d{3})\d+(?=(?:Z|[+-]\d{2}:?\d{2})$)/i, '$1');
      const dt = new DateCtor(normIso);
      if (Number.isFinite(dt.getTime())) {
        return { kind: 'instant', date: dt, ymd: '', raw: s };
      }
    }
    return { kind: 'raw', date: null, ymd: '', raw: s };
  }

  function fmtLocalOffset(dt) {
    const offMin = -dt.getTimezoneOffset();
    const sign = offMin >= 0 ? '+' : '-';
    const abs = Math.abs(offMin);
    return `UTC${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
  }

  function fmtDatePartsLocal(dt, withSeconds = false) {
    const y = pad4Year(dt.getFullYear());
    const m = pad2(dt.getMonth() + 1);
    const d = pad2(dt.getDate());
    const hh = pad2(dt.getHours());
    const mm = pad2(dt.getMinutes());
    if (!withSeconds) return `${y}-${m}-${d} ${hh}:${mm}`;
    const ss = pad2(dt.getSeconds());
    return `${y}-${m}-${d} ${hh}:${mm}:${ss}`;
  }

  function fmtBrowserTime(input, { seconds = false, includeOffset = false, fallback = '' } = {}) {
    const parsed = parseFlexibleTimestamp(input);
    if (parsed.kind === 'empty') return fallback;
    if (parsed.kind === 'date-only') return parsed.ymd;
    if (parsed.kind === 'raw') return parsed.raw;
    const base = fmtDatePartsLocal(parsed.date, seconds);
    return includeOffset ? `${base} ${fmtLocalOffset(parsed.date)}` : base;
  }

  function fmtBrowserTimeTitle(input) {
    const parsed = parseFlexibleTimestamp(input);
    if (parsed.kind !== 'instant') return '';
    const localFull = fmtDatePartsLocal(parsed.date, true);
    const offset = fmtLocalOffset(parsed.date);
    const utcIso = parsed.date.toISOString().replace(/\.\d{3}Z$/, 'Z').replace('T', ' ').replace('Z', ' UTC');
    return `${localFull} (${offset}) · ${utcIso}`;
  }

  function fmtBrowserTimeRange(startRaw, endRaw) {
    const sTxt = fmtBrowserTime(startRaw, { seconds: false, fallback: '' });
    const eTxt = fmtBrowserTime(endRaw, { seconds: false, fallback: '' });
    if (sTxt && eTxt) return sTxt === eTxt ? sTxt : `${sTxt} ~ ${eTxt}`;
    return sTxt || eTxt || '';
  }

  function ymdToBrowserDayIso(ymd, isEnd = false) {
    const m = String(ymd || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return '';
    const DateCtor = getDateCtor();
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const da = Number(m[3]);
    const probe = new DateCtor(`${m[1]}-${m[2]}-${m[3]}T00:00:00.000Z`);
    if (
      !Number.isFinite(probe.getTime()) ||
      probe.getUTCFullYear() !== y ||
      probe.getUTCMonth() !== mo - 1 ||
      probe.getUTCDate() !== da
    ) {
      return '';
    }
    if (!isEnd) {
      const startDt = localDayStartDate(DateCtor, y, mo - 1, da);
      return Number.isFinite(startDt.getTime()) ? fmtBoundIso(DateCtor, startDt) : '';
    }
    const nextUtc = new DateCtor(probe.getTime() + 86400000);
    const nextStart = localDayStartDate(DateCtor, nextUtc.getUTCFullYear(), nextUtc.getUTCMonth(), nextUtc.getUTCDate());
    if (!Number.isFinite(nextStart.getTime())) return '';
    const endDt = new DateCtor(nextStart.getTime() - 1);
    return Number.isFinite(endDt.getTime()) ? fmtBoundIso(DateCtor, endDt) : '';
  }

  global.ArchiveViewerTime = {
    parseFlexibleTimestamp,
    fmtLocalOffset,
    fmtBrowserTime,
    fmtBrowserTimeTitle,
    fmtBrowserTimeRange,
    ymdToBrowserDayIso,
  };

  function getActiveDateBounds() {
    const preset = state.datePreset;
    if (!preset) return { since: '', until: '' };
    const DateCtor = getDateCtor();
    const now = new DateCtor();
    if (preset === 'today' || preset === '7d' || preset === '30d') {
      const spanDays = preset === 'today' ? 0 : preset === '7d' ? 6 : 29;
      const startWall = makeLocalWallDate(DateCtor, now.getFullYear(), now.getMonth(), now.getDate() - spanDays, 12, 0, 0, 0);
      const startYmd = `${pad4Year(startWall.getFullYear())}-${pad2(startWall.getMonth() + 1)}-${pad2(startWall.getDate())}`;
      const todayYmd = `${pad4Year(now.getFullYear())}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
      return {
        since: ymdToBrowserDayIso(startYmd, false),
        until: ymdToBrowserDayIso(todayYmd, true),
      };
    }
    if (preset === 'custom') {
      return {
        since: state.since ? ymdToBrowserDayIso(state.since, false) : '',
        until: state.until ? ymdToBrowserDayIso(state.until, true) : '',
      };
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
    onOpenThread: (tid, source = 't3') => openLinkedSession(source, tid),
    onBrowseDir: dir => switchSidebar('files', dir),
    onToast: showToast,
  });

  function openFile(filePath, line = 1, fromSession = false) {
    workbench.openFile(filePath, { line, split: Boolean(fromSession && state.lastSession) });
  }

  async function safeCopySessionId(id) {
    if (!id || !navigator?.clipboard?.writeText) return false;
    try {
      await navigator.clipboard.writeText(id);
      return true;
    } catch {
      return false;
    }
  }

  async function openLinkedSession(source, id) {
    const src = (source || 't3').trim().toLowerCase();
    if (!id) return;
    if (!state.sources.some(s => s.id === src)) {
      const currentViewSeq = mainViewReqSeq;
      const copied = await safeCopySessionId(id);
      if (currentViewSeq !== mainViewReqSeq) return;
      showToast(t(copied ? 'vkSessionSourceMissing' : 'vkSessionSourceMissingNoCopy', { source: src, id }));
      return;
    }
    const navSeq = ++mainViewReqSeq;
    if (state.activeSource !== '__all__' && state.activeSource !== src) {
      await selectSource(src, { skipList: false });
      if (navSeq !== mainViewReqSeq) return;
    }
    const res = await openSession(src, id, { suppressErrorToast: true });
    if (!res?.ok && !res?.isAuth && !res?.stale && res?.viewSeq === mainViewReqSeq) {
      const copied = await safeCopySessionId(id);
      if (res?.viewSeq !== mainViewReqSeq) return;
      showToast(t(copied ? 'vkSessionOpenFailed' : 'vkSessionOpenFailedNoCopy', { source: src, id, err: res?.error || 'not found' }));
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
    if ($('lblHideSettled')) $('lblHideSettled').textContent = t('hideSettled');
    if (!isHelp && state.lastSession) {
      setViewerSettledBadge(Boolean(state.lastSession.settled), state.lastSession.settledAt || '');
      setViewerIndexTruncatedBadge(Boolean(state.lastSession.indexTruncated));
    }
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
    if ($('btnResume')) $('btnResume').textContent = t('copyResume');
    $('btnCopyId').textContent = t('copyId');
    $('btnExport').textContent = t('exportMd');
    if ($('lblExportFm')) $('lblExportFm').textContent = t('exportFmLabel');
    if ($('lblExportTs')) $('lblExportTs').textContent = t('exportTsLabel');
    if ($('btnExportOpts')) {
      $('btnExportOpts').title = t('exportOptsTitle');
      $('btnExportOpts').setAttribute('aria-label', t('exportOptsTitle'));
    }
    if ($('activeTasksToggle')) {
      $('activeTasksToggle').title = t('activeTasksToggleTitle');
      $('activeTasksToggle').setAttribute('aria-label', t('activeTasksToggleTitle'));
    }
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
    updateActiveChromeBadges();
  }

  function setExportControlsVisible(visible) {
    $('btnExport')?.classList.toggle('vk-hidden', !visible);
    $('exportGroup')?.classList.toggle('vk-hidden', !visible);
    if (!visible) {
      $('exportOptsMenu')?.classList.add('vk-hidden');
      $('btnExportOpts')?.setAttribute('aria-expanded', 'false');
    }
  }

  function loadExportOpts() {
    try {
      const raw = JSON.parse(localStorage.getItem(EXPORT_OPTS_KEY) || '{}');
      if (raw && typeof raw === 'object') {
        state.exportOpts = {
          frontmatter: raw.frontmatter !== false,
          timestamps: raw.timestamps !== false,
        };
      }
    } catch {
      state.exportOpts = { frontmatter: true, timestamps: true };
    }
    if ($('chkExportFm')) $('chkExportFm').checked = state.exportOpts.frontmatter;
    if ($('chkExportTs')) $('chkExportTs').checked = state.exportOpts.timestamps;
  }

  function saveExportOpts() {
    try {
      localStorage.setItem(EXPORT_OPTS_KEY, JSON.stringify(state.exportOpts));
    } catch {}
  }

  function loadHideSettledPref() {
    try {
      state.hideSettled = localStorage.getItem(HIDE_SETTLED_KEY) === '1';
    } catch {
      state.hideSettled = false;
    }
    if ($('hideSettled')) $('hideSettled').checked = state.hideSettled;
  }

  function saveHideSettledPref() {
    try {
      localStorage.setItem(HIDE_SETTLED_KEY, state.hideSettled ? '1' : '0');
    } catch {}
  }

  function setViewerSettledBadge(settled, settledAt = '') {
    const badge = $('vSettledBadge');
    if (!badge) return;
    badge.classList.toggle('vk-hidden', !settled);
    if (settled) {
      const settledTip = fmtBrowserTimeTitle(settledAt) || fmtBrowserTime(settledAt, { seconds: true, includeOffset: true });
      badge.title = settledTip ? `${t('settledBadgeTitle')}: ${settledTip}` : t('settledBadgeTitle');
    } else {
      badge.title = '';
    }
  }

  function setViewerIndexTruncatedBadge(truncated) {
    const badge = $('vIndexTruncatedBadge');
    if (!badge) return;
    badge.classList.toggle('vk-hidden', !truncated);
    if (truncated) {
      badge.textContent = t('indexTruncatedBadge');
      badge.title = t('indexTruncatedTitle');
    } else {
      badge.title = '';
    }
  }

  function loadActivePanelPref() {
    try {
      if (typeof sessionStorage !== 'undefined') {
        state.activePanelCollapsed = sessionStorage.getItem(ACTIVE_COLLAPSED_KEY) === '1';
      }
    } catch {
      state.activePanelCollapsed = false;
    }
  }

  function saveActivePanelPref() {
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(ACTIVE_COLLAPSED_KEY, state.activePanelCollapsed ? '1' : '0');
      }
    } catch {}
  }

  function formatElapsed(iso, nowMs = Date.now()) {
    if (!iso) return '00:00';
    const startMs = Date.parse(iso);
    if (!Number.isFinite(startMs)) return '00:00';
    const totalSec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const pad = n => String(n).padStart(2, '0');
    return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
  }

  function tickStopwatches() {
    const nowMs = Date.now();
    const seen = new Set();
    const lists = [
      document.querySelectorAll?.('[data-started-at]'),
      $('activeTasksList')?.querySelectorAll?.('[data-started-at]'),
      $('messages')?.querySelectorAll?.('[data-started-at]'),
    ];
    for (const nodes of lists) {
      if (!nodes) continue;
      for (const el of nodes) {
        if (!el || seen.has(el)) continue;
        seen.add(el);
        const ts = el.dataset?.startedAt || el.getAttribute?.('data-started-at') || '';
        if (ts) el.textContent = formatElapsed(ts, nowMs);
      }
    }
  }

  function stopActiveTicker() {
    if (activeTickTimer) {
      if (typeof global.clearInterval === 'function') global.clearInterval(activeTickTimer);
      else clearTimeout(activeTickTimer);
      activeTickTimer = null;
    }
  }

  function stopActivePolling() {
    if (activePollTimer) {
      clearTimeout(activePollTimer);
      activePollTimer = null;
    }
    stopActiveTicker();
  }

  function syncActiveTicker() {
    const needsTick = !document.hidden && (state.activeTasks.length > 0 || Boolean(state.lastSession?.activeRun));
    if (!needsTick) {
      stopActiveTicker();
      return;
    }
    if (activeTickTimer) return;
    if (typeof global.setInterval === 'function') {
      activeTickTimer = global.setInterval(tickStopwatches, 1000);
      activeTickTimer?.unref?.();
    }
  }

  function activeTaskStateLabel(task) {
    if (task.state === 'waiting') return t('activeWaiting');
    if (task.state === 'queued') return t('activeQueued');
    return t('activeRunning');
  }

  function updateActiveChromeBadges() {
    const cnt = state.activeTasks.length;
    const tabEl = $('tabSessions');
    if (tabEl) {
      tabEl.textContent = cnt > 0 ? `${t('tabSessions')} (${cnt})` : t('tabSessions');
    }
    const sbBtn = $('btnToggleSidebar');
    if (sbBtn && sbBtn.textContent) {
      const clean = sbBtn.textContent.replace(/\s*⚡\d+$/, '');
      sbBtn.textContent = cnt > 0 ? `${clean} ⚡${cnt}` : clean;
    }
  }

  function getVisibleActiveTasks() {
    if (
      !state.activeSource ||
      state.activeSource === '__all__' ||
      state.activeSource === '__starred__' ||
      state.activeSource === '__addon__' ||
      state.activeSource === '__mcp__'
    ) {
      return state.activeTasks;
    }
    return state.activeTasks.filter(task => task.source === state.activeSource);
  }

  function renderActiveTasksPanel() {
    const panel = $('activeTasksPanel');
    const listEl = $('activeTasksList');
    const titleEl = $('activeTasksTitle');
    const toggleBtn = $('activeTasksToggle');
    if (!panel || !listEl) return;

    const visibleTasks = getVisibleActiveTasks();
    if (!visibleTasks.length) {
      panel.classList.add('vk-hidden');
      listEl.innerHTML = '';
      if (titleEl) titleEl.textContent = t('activeTasksTitle', { n: 0 });
      updateActiveChromeBadges();
      return;
    }

    panel.classList.remove('vk-hidden');
    panel.classList.toggle('collapsed', Boolean(state.activePanelCollapsed));
    if (titleEl) titleEl.textContent = t('activeTasksTitle', { n: visibleTasks.length });
    if (toggleBtn) {
      toggleBtn.textContent = state.activePanelCollapsed ? '▾' : '▴';
      toggleBtn.setAttribute('aria-expanded', state.activePanelCollapsed ? 'false' : 'true');
    }

    listEl.innerHTML = visibleTasks.map(task => {
      const isSelected = state.selectedId === task.id && (!state.selectedSource || state.selectedSource === task.source);
      const started = task.startedAt || task.requestedAt || '';
      const prefix = task.isSubagent ? `${t('activeSubagentPrefix')} · ` : '';
      return `
        <div class="active-task-card state-${esc(task.state)}${task.stale ? ' stale' : ''}${isSelected ? ' active' : ''}" role="button" tabindex="0" data-active-task-id="${esc(task.id)}" data-active-task-src="${esc(task.source)}">
          <div class="active-task-top">
            <span class="aav-pulse-dot state-${esc(task.state)}" aria-hidden="true"></span>
            <span class="active-task-name">${esc(prefix + (task.title || task.id))}</span>
            <span class="badge aav-stopwatch" data-started-at="${esc(started)}">${esc(formatElapsed(started))}</span>
          </div>
          <div class="active-task-meta">
            <span class="badge aav-live-badge ${task.state === 'waiting' ? 'waiting' : ''}">${esc(activeTaskStateLabel(task))}</span>
            ${task.stale ? `<span class="badge warn">${esc(t('activeStale'))}</span>` : ''}
            ${task.group ? `<span class="badge">${esc(task.group)}</span>` : ''}
            ${task.model ? `<span class="badge">${esc(task.model)}</span>` : ''}
            ${task.queuedCount > 0 ? `<span class="badge">${esc(t('activeQueuedSuffix', { n: task.queuedCount }))}</span>` : ''}
          </div>
          ${task.latestAction ? `<div class="active-task-action">${esc(task.latestAction)}</div>` : ''}
        </div>
      `;
    }).join('');

    listEl.querySelectorAll('[data-active-task-id]').forEach(card => {
      card.addEventListener('click', () => {
        const src = card.dataset.activeTaskSrc || 't3';
        const tid = card.dataset.activeTaskId;
        if (tid) openSession(src, tid);
      });
    });
    updateActiveChromeBadges();
  }

  function hasActiveTasksCapability() {
    return state.sources.some(s => Boolean(s.capabilities?.activeTasks));
  }

  function scheduleNextActivePoll() {
    if (activePollTimer) {
      clearTimeout(activePollTimer);
      activePollTimer = null;
    }
    if (document.hidden || !hasActiveTasksCapability()) return;
    const delayMs = state.activeTasks.length > 0 ? 4000 : 12000;
    activePollTimer = setTimeout(() => {
      activePollTimer = null;
      pollActiveTasks().catch(() => {});
    }, delayMs);
    activePollTimer?.unref?.();
  }

  function taskProgressSig(tItem) {
    if (!tItem) return '';
    return [
      tItem.runId || '',
      tItem.state || '',
      tItem.status || '',
      tItem.updatedAt || '',
      tItem.latestAction || '',
      tItem.pendingKind || '',
      String(tItem.queuedCount ?? 0),
      tItem.draftUpdatedAt || '',
      String(tItem.draftLength ?? 0),
    ].join('|');
  }

  function canAutoRefreshRenderedSession() {
    const cur = state.lastSession;
    if (!cur || state.viewingHelp) return false;
    if (renderedSessionViewSeq === 0 || renderedSessionViewSeq !== mainViewReqSeq) return false;
    if (state.selectedId !== cur.id) return false;
    if (state.selectedSource && state.selectedSource !== cur.source) return false;
    return true;
  }

  function syncSessionListLiveBadges(prevMap = null) {
    const listEl = $('list');
    if (!listEl) return;
    const cards = listEl.querySelectorAll?.('.item') || [];
    let handledRealMeta = false;
    let changedVisibleCard = false;

    for (const card of cards) {
      const src = card.dataset?.src || '';
      const sid = card.dataset?.id || '';
      if (!src || !sid) continue;
      const key = `${src}:${sid}`;
      const liveTask = state.activeTasksMap.get(key) || null;
      const prevTask = prevMap ? (prevMap.get(key) || null) : null;
      if (Boolean(liveTask) !== Boolean(prevTask) || liveTask?.state !== prevTask?.state) {
        changedVisibleCard = true;
      }
      const metaEl = card.querySelector?.('.item-meta');
      if (!metaEl || !metaEl.classList?.contains?.('item-meta')) continue;
      handledRealMeta = true;
      const existing = metaEl.querySelector?.('[data-live-badge="1"], .aav-live-badge');
      const hasRealBadge = Boolean(existing && existing.classList?.contains?.('aav-live-badge'));
      if (!liveTask) {
        if (hasRealBadge) existing.remove?.();
        continue;
      }
      const badgeCls = `badge aav-live-badge${liveTask.state === 'waiting' ? ' waiting' : ''}`;
      const badgeTxt = `⚡ ${activeTaskStateLabel(liveTask)}`;
      if (hasRealBadge) {
        existing.className = badgeCls;
        existing.setAttribute?.('data-live-badge', '1');
        existing.textContent = badgeTxt;
      } else if (typeof metaEl.insertAdjacentHTML === 'function') {
        metaEl.insertAdjacentHTML(
          'afterbegin',
          `<span class="${badgeCls}" data-live-badge="1">${esc(badgeTxt)}</span>`,
        );
      } else if (typeof document.createElement === 'function' && typeof metaEl.insertBefore === 'function') {
        const sp = document.createElement('span');
        sp.className = badgeCls;
        sp.setAttribute?.('data-live-badge', '1');
        sp.textContent = badgeTxt;
        metaEl.insertBefore(sp, metaEl.firstChild || null);
      }
    }

    if (!handledRealMeta && changedVisibleCard) {
      if (state.activeSource === '__starred__') {
        renderStarredList();
      } else if (
        state.listItems.length > 0 &&
        state.activeSource &&
        !['__all__', '__mcp__', '__addon__'].includes(state.activeSource)
      ) {
        const loadMoreHtml = state.listHasMore
          ? `<div class="aav-load-more-wrap"><button type="button" id="btnLoadMore" class="aav-load-more-btn" data-load-more="1">${esc(t('loadMore', { shown: state.listItems.length, total: state.listTotal }))}</button></div>`
          : '';
        listEl.innerHTML =
          state.listItems.map(it => renderSessionCardHtml(it, state.activeSource, Boolean(state.q))).join('') +
          loadMoreHtml;
        listEl.querySelectorAll('.item').forEach(el => {
          el.addEventListener('click', () => openSession(state.activeSource, el.dataset.id));
        });
        listEl.querySelectorAll('[data-load-more]').forEach(btn => {
          btn.addEventListener('click', () => loadList({ append: true }));
        });
      }
    }
  }

  async function pollActiveTasks({ refreshOpen = true } = {}) {
    if (!hasActiveTasksCapability()) {
      stopActivePolling();
      const prevMap = state.activeTasksMap;
      state.activeTasks = [];
      state.activeTasksMap = new Map();
      renderActiveTasksPanel();
      syncSessionListLiveBadges(prevMap);
      return;
    }
    const reqSeq = ++activePollReqSeq;
    try {
      const r = await apiFetch('/api/active-tasks');
      const data = await readApiJson(r);
      if (reqSeq !== activePollReqSeq) return;
      const rawItems = Array.isArray(data.items) ? data.items : [];
      const errorSources = new Set(
        (Array.isArray(data.errors) ? data.errors : [])
          .map(e => String(e?.source || '').trim())
          .filter(Boolean),
      );
      const prevMap = state.activeTasksMap;
      const nextMap = new Map();
      for (const it of rawItems) {
        nextMap.set(`${it.source}:${it.id}`, it);
      }
      if (errorSources.size > 0) {
        for (const [key, prevTask] of prevMap.entries()) {
          if (errorSources.has(prevTask.source) && !nextMap.has(key)) {
            nextMap.set(key, prevTask);
          }
        }
      }

      const disappearedKeys = [];
      for (const [key, prevTask] of prevMap.entries()) {
        if (!nextMap.has(key) && !errorSources.has(prevTask.source)) {
          disappearedKeys.push(key);
        }
      }

      const mergedItems = [...nextMap.values()];
      if (errorSources.size > 0 && mergedItems.length > 1) {
        const stateOrder = { waiting: 0, running: 1, queued: 2 };
        mergedItems.sort((a, b) => {
          const staleDiff = Number(Boolean(a.stale)) - Number(Boolean(b.stale));
          if (staleDiff !== 0) return staleDiff;
          const stateDiff = (stateOrder[a.state] ?? 9) - (stateOrder[b.state] ?? 9);
          if (stateDiff !== 0) return stateDiff;
          const updDiff = String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
          if (updDiff !== 0) return updDiff;
          return String(a.id || '').localeCompare(String(b.id || ''));
        });
      }

      state.activeTasks = mergedItems;
      state.activeTasksMap = nextMap;
      if ($('activeTasksPollBadge') && data.polledAt) {
        $('activeTasksPollBadge').textContent = String(data.polledAt).slice(11, 19);
      }
      renderActiveTasksPanel();
      renderSourceBar();
      syncSessionListLiveBadges(prevMap);
      syncActiveTicker();

      const canRefresh = canAutoRefreshRenderedSession();
      const openKey = canRefresh ? `${state.lastSession.source}:${state.lastSession.id}` : '';

      if (disappearedKeys.length > 0) {
        refreshHealth().catch(() => {});
        if (state.activeSource === '__all__') {
          loadCrossSourceList().catch(() => {});
        } else if (state.activeSource && !['__starred__', '__mcp__', '__addon__'].includes(state.activeSource)) {
          refreshSingleSourceGroupsAndList(state.activeSource).catch(() => {});
        }
        if (refreshOpen && openKey && disappearedKeys.includes(openKey)) {
          await openSession(state.lastSession.source, state.lastSession.id, { preserveScroll: true });
        }
      } else if (openKey && nextMap.has(openKey)) {
        const curTask = nextMap.get(openKey);
        const curSig = taskProgressSig(curTask);
        if (!refreshOpen) {
          state.lastSession._lastPolledTaskSig = curSig;
        } else if (curSig !== state.lastSession._lastPolledTaskSig) {
          await openSession(state.lastSession.source, state.lastSession.id, { preserveScroll: true });
        }
      }
    } catch (err) {
      if (err?.isAuth) {
        stopActivePolling();
        return;
      }
    } finally {
      if (reqSeq === activePollReqSeq) {
        scheduleNextActivePoll();
      }
    }
  }

  function activeSourceObj() {
    return state.sources.find(s => s.id === state.activeSource) || null;
  }

  function supportsSettledFilter() {
    if (state.activeSource === '__all__') {
      return state.sources.some(s => Boolean(s.capabilities?.settledFilter));
    }
    if (!state.activeSource || ['__starred__', '__mcp__', '__addon__'].includes(state.activeSource)) {
      return false;
    }
    return Boolean(activeSourceObj()?.capabilities?.settledFilter);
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
    const showHideSettled = supportsSettledFilter();
    $('role').classList.toggle('vk-hidden', hideRole);
    $('regexWrap').classList.toggle('vk-hidden', hideRegex);
    $('hideSettledWrap')?.classList.toggle('vk-hidden', !showHideSettled);
    if ($('hideSettled')) $('hideSettled').checked = state.hideSettled;
    $('dateRange').classList.toggle('vk-hidden', hideDate);
    const showCustomDate = !hideDate && state.datePreset === 'custom';
    $('dateSince').classList.toggle('vk-hidden', !showCustomDate);
    $('dateUntil').classList.toggle('vk-hidden', !showCustomDate);
    $('mcpMode').classList.toggle('vk-hidden', !isMcp);
    $('mcpScope').classList.toggle('vk-hidden', !isMcp);
    const hasFilters = !hideRole || !hideRegex || !hideDate || showHideSettled || isMcp;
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
    const focused = document.activeElement?.dataset?.src;
    const pills = [];
    if (state.sources.length > 1) {
      const totalActive = state.activeTasks.length;
      const allLiveBadge = totalActive > 0 ? ` <span class="badge aav-live-badge">⚡${totalActive}</span>` : '';
      pills.push(`<button type="button" class="src-pill ${state.activeSource === '__all__' ? 'active' : ''}" data-src="__all__">${esc(t('allSources'))}${allLiveBadge}</button>`);
      pills.push('<span class="src-sep" aria-hidden="true"></span>');
    }
    for (const s of state.sources) {
      const h = state.health?.sources?.find(x => x.id === s.id);
      const cnt = h && typeof h.count === 'number' ? ` (${h.count})` : '';
      const activeForSrc = state.activeTasks.filter(x => x.source === s.id).length;
      const liveBadge = activeForSrc > 0 ? ` <span class="badge aav-live-badge">⚡${activeForSrc}</span>` : '';
      pills.push(`<button type="button" class="src-pill ${state.activeSource === s.id ? 'active' : ''}" data-src="${esc(s.id)}">${esc(s.label)}${cnt}${liveBadge}</button>`);
    }
    bar.innerHTML = pills.join('');
    const favorites = $('sideFavorites');
    const search = $('searchMcp');
    if (favorites) favorites.innerHTML = `<button type="button" class="src-pill ${state.activeSource === '__starred__' ? 'active' : ''}" data-src="__starred__">${esc(t('starred'))}${state.bookmarks.length ? ` (${state.bookmarks.length})` : ''}</button>`;
    if (state.health?.mcp?.configured) {
      if (search) search.innerHTML = `<button type="button" class="src-pill mcp-pill ${state.activeSource === '__mcp__' ? 'active' : ''}" data-src="__mcp__" title="${esc(t('mcpSourceTitle'))}">${esc(t('mcpSource'))}</button>`;
    } else {
      const hasCand = (state.health?.mcp?.onboardingCandidatesCount || 0) > 0;
      if (search) search.innerHTML = `<button type="button" class="src-pill addon-pill ${state.activeSource === '__addon__' ? 'active' : ''}" data-src="__addon__" title="${esc(t('addonPillTitle'))}">${esc(t('addonPill'))}${hasCand ? '<span class="addon-dot" aria-hidden="true"></span>' : ''}</button>`;
    }
    for (const host of [bar, favorites, search]) {
      host?.querySelectorAll('.src-pill').forEach(el => {
        el.addEventListener('click', () => {
          if (host === favorites) switchSidebar('sessions');
          return selectSource(el.dataset.src);
        });
      });
    }
    fitSources(focused);
  }

  function fitSources(focused = document.activeElement?.dataset?.src) {
    const bar = $('sourceBar');
    const menu = $('moreSources');
    if (!menu || !bar.clientWidth) return;
    const buttons = Array.from(bar.querySelectorAll('.src-pill'));
    const hadMenuFocus = document.activeElement === menu;
    const restoreFocus = () => {
      const id = hadMenuFocus ? state.activeSource : focused;
      if (!id) return;
      const button = buttons.find(b => b.dataset.src === id);
      if (button) (button.hidden ? menu : button).focus();
      else if (hadMenuFocus) (menu.classList.contains('vk-hidden') ? buttons[0] : menu)?.focus();
    };
    for (const button of buttons) button.hidden = false;
    menu.classList.add('vk-hidden');
    if (bar.scrollWidth <= bar.clientWidth) return restoreFocus();
    menu.classList.remove('vk-hidden');
    menu.setAttribute('aria-label', t('moreSources'));
    menu.innerHTML = '<option value="">' + esc(t('moreSources')) + '</option>';
    for (const button of buttons.reverse()) {
      if (bar.scrollWidth <= bar.clientWidth || button.dataset.src === '__all__') break;
      button.hidden = true;
      menu.add(new Option(button.textContent, button.dataset.src), 1);
    }
    menu.value = buttons.some(b => b.hidden && b.dataset.src === state.activeSource) ? state.activeSource : '';
    menu.classList.toggle('active', Boolean(menu.value));
    restoreFocus();
  }

  $('moreSources')?.addEventListener('change', event => {
    if (event.target.value) selectSource(event.target.value);
    else fitSources();
  });
  global.addEventListener?.('resize', () => fitSources());

  async function selectSource(srcId, opts = {}) {
    if (srcId === '__mcp__' && !state.health?.mcp?.configured) {
      srcId = '__addon__';
    }
    listReqSeq++;
    listRequest?.abort();
    groupReqSeq++;
    groupRequest?.abort();
    $('groupBar').innerHTML = '';
    state.activeSource = srcId;
    state.group = '';
    resetSingleSourcePagination();
    renderSourceBar();
    renderActiveTasksPanel();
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
      $('groupBar').innerHTML = '';
      $('statusLine').textContent = t('statusAddon');
      await openAddonOnboarding();
      return;
    }
    if (srcId === '__mcp__') {
      $('groupBar').innerHTML = '';
      $('statusLine').textContent = state.health?.mcp?.profileLabel || 'MCP Search';
      renderMcpList(state.mcpHits);
      return;
    }
    if (srcId === '__starred__') {
      $('groupBar').innerHTML = '';
      renderStarredList();
      return;
    }
    if (srcId === '__all__') {
      $('groupBar').innerHTML = '';
      if (!opts.skipList) await loadCrossSourceList();
      return;
    }
    if (opts.skipList) {
      await loadGroups();
      return;
    }
    await refreshSingleSourceGroupsAndList(srcId);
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
    const hideSettledActive = Boolean(state.hideSettled && supportsSettledFilter());
    const hasFilters = Boolean(state.role || state.datePreset || state.since || state.until || state.group || regexActiveForScope || hideSettledActive);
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
    renderedSessionViewSeq = 0;
    updateStarButton();
    setOutlineVisible(false);
    setInFindVisible(false);
    setViewerSettledBadge(false);
    setViewerIndexTruncatedBadge(false);
    $('viewerHead').classList.remove('vk-hidden');
    $('vTitle').textContent = t('addonTitle');
    $('vSub').textContent = t('addonSub');
    $('vSub').title = '';
    $('btnBrowseWs').classList.add('vk-hidden');
    $('btnRecall').classList.add('vk-hidden');
    $('recallRestartWrap').classList.add('vk-hidden');
    $('btnOutline').classList.add('vk-hidden');
    $('btnInFind').classList.add('vk-hidden');
    $('btnCopyId').classList.add('vk-hidden');
    $('btnResume')?.classList.add('vk-hidden');
    setExportControlsVisible(false);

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
    groupRequest?.abort();
    groupRequest = typeof AbortController === 'function' ? new AbortController() : null;
    const src = activeSourceObj();
    const bar = $('groupBar');
    if (!src || !src.capabilities?.groups) {
      bar.innerHTML = '';
      return { applied: seq === groupReqSeq };
    }
    const targetSrcId = src.id;
    try {
      const qs = state.hideSettled && src.capabilities?.settledFilter ? '?exclude_settled=1' : '';
      const r = await apiFetch(`/api/sources/${encodeURIComponent(src.id)}/groups${qs}`, groupRequest ? { signal: groupRequest.signal } : undefined);
      const j = await readApiJson(r);
      if (seq !== groupReqSeq || state.activeSource !== targetSrcId) return { applied: false };
      const items = j.items || [];
      if (state.group && !items.some(g => g.id === state.group)) {
        state.group = '';
      }
      const total = items.reduce((a, b) => a + (b.count || 0), 0);
      const pills = [{ id: '', label: `${t('all')} (${total})` }].concat(
        items.map(g => ({ id: g.id, label: `${g.label} (${g.count})` })),
      );
      bar.innerHTML = pills
        .map(p => `<span class="pill ${state.group === p.id ? 'active' : ''}" role="button" tabindex="0" data-grp="${esc(p.id)}">${esc(p.label)}</span>`)
        .join('');
      bar.querySelectorAll('.pill').forEach(el => {
        el.addEventListener('click', () => {
          if (state.activeSource !== targetSrcId) return;
          state.group = el.dataset.grp;
          bar.querySelectorAll('.pill').forEach(pill => pill.classList.toggle('active', pill === el));
          syncToolbarControls();
          loadList();
        });
      });
      return { applied: true };
    } catch {
      if (seq === groupReqSeq && state.activeSource === targetSrcId) {
        bar.innerHTML = '';
        return { applied: true };
      }
      return { applied: false };
    }
  }

  async function refreshSingleSourceGroupsAndList(expectedSrc = state.activeSource) {
    if (!expectedSrc || ['__all__', '__starred__', '__mcp__', '__addon__'].includes(expectedSrc)) return;
    if (expectedSrc !== state.activeSource) return;
    if (!state.group) {
      await Promise.all([loadGroups(), loadList()]);
      return;
    }
    // A selected group may disappear after a filter change.
    const grpRes = await loadGroups();
    if (!grpRes?.applied || state.activeSource !== expectedSrc) return;
    await loadList();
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
    const liveTask = state.activeTasksMap?.get(`${sourceId}:${it.id}`);
    const liveBadge = liveTask
      ? `<span class="badge aav-live-badge ${liveTask.state === 'waiting' ? 'waiting' : ''}" data-live-badge="1">⚡ ${esc(activeTaskStateLabel(liveTask))}</span>`
      : '';
    const starMark = isStarred(sourceId, it.id) ? '⭐ ' : '';
    const isActive = state.selectedId === it.id && (!state.selectedSource || state.selectedSource === sourceId);
    const settledTip = it.settledAt ? fmtBrowserTimeTitle(it.settledAt) || it.settledAt : '';
    const rawCardTs = (it.lastMessageAt || it.updatedAt) || '';
    const cardTs = fmtBrowserTime(rawCardTs, { seconds: false });
    const cardTsTip = fmtBrowserTimeTitle(rawCardTs);
    // Keep `<div class="item..." data-id="..." data-src="..."` prefix order intact for VM harness compatibility
    return `
      <div class="item ${isActive ? 'active' : ''}" data-id="${esc(it.id)}" data-src="${esc(sourceId)}" role="button" tabindex="0">
        <div class="item-title">${starMark}${showHighlight ? highlightText(it.title, state.q, state.regex) : esc(it.title)}</div>
        <div class="item-meta">
          ${liveBadge}
          ${tierBadge}
          ${it.group ? `<span class="badge">${esc(it.group)}</span>` : ''}
          ${it.role ? `<span class="badge">${esc(it.role)}</span>` : ''}
          ${typeof it.messageCount === 'number' ? `<span>${it.messageCount} msgs</span>` : ''}
          ${it.sizeKB ? `<span>${it.sizeKB} KB</span>` : ''}
          ${it.archived ? '<span class="badge arch">ARCH</span>' : ''}
          ${it.settled ? `<span class="badge settled"${settledTip ? ` title="${esc(settledTip)}"` : ''}>SETTLED</span>` : ''}
          ${cardTs ? `<span class="aav-item-ts"${cardTsTip ? ` title="${esc(cardTsTip)}"` : ''}>${esc(cardTs)}</span>` : ''}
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
    if (state.hideSettled && supportsSettledFilter()) params.set('exclude_settled', '1');
    const { since, until } = getActiveDateBounds();
    if (since) params.set('since', since);
    if (until) params.set('until', until);
    params.set('workspaces', '1');
    if (state.group) params.set('workspace', state.group);
    params.set('limit', state.q ? '25' : '15');

    st.textContent = t('loading');
    try {
      const r = await apiFetch('/api/search?' + params.toString(), beginListRequest());
      const data = await readApiJson(r);
      if (seq !== listReqSeq || state.activeSource !== '__all__') return;
      const options = data.workspaces || [];
      const bar = $('groupBar');
      if (state.group && !data.hasErrors && !options.some(w => w.id === state.group)) {
        state.group = '';
        return loadCrossSourceList();
      }
      bar.innerHTML = options.length || state.group
        ? [{ id: '', label: t('all') }, ...options].map(w =>
          `<button type="button" class="pill ${state.group === w.id ? 'active' : ''}" aria-pressed="${state.group === w.id}" data-grp="${esc(w.id)}">${esc(w.label)}</button>`
        ).join('') : '';
      bar.querySelectorAll('.pill').forEach(button => button.addEventListener('click', () => {
        if (state.activeSource !== '__all__' || seq !== listReqSeq) return;
        state.group = button.dataset.grp;
        loadCrossSourceList();
      }));
      const allResults = data.results || [];
      const groups = allResults.filter(g => g.items && g.items.length > 0);
      const failed = allResults.filter(g => g.error);
      const unsupported = allResults.filter(g => g.engine === 'unsupported');
      const unsupportedNames = unsupported.map(u => u.label || u.source);
      const anyMetadataOnly = allResults.some(g => g.metadataOnly);
      const anyTruncated = Boolean(data.truncated) || allResults.some(g => g.truncated);
      const anyRegexFieldCapped = Boolean(data.regexFieldCapped) || allResults.some(g => g.regexFieldCapped);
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
      if (anyRegexFieldCapped) statusTxt += t('statusRegexFieldCapped');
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
        const zeroRegexCapHtml = anyRegexFieldCapped
          ? `<div class="aav-scan-cap-note" role="status">${esc(t('regexFieldCappedZeroNote'))}</div>`
          : '';
        listEl.innerHTML = `<div class="empty">${esc(state.q ? t('noResults') : t('noSessions'))}</div>` + diagHtml + zeroRegexCapHtml + nudgeHtml;
        bindNudgeButtons(listEl);
        return;
      }
      const perSourceCap = state.q ? 25 : 15;
      listEl.innerHTML = errHtml + unsupportedBannerHtml + groups.map(g => {
        const truncSuffix = g.truncated ? ' · ⚠' : '';
        const hitSourceCap = Boolean(g.hasMore || g.truncated || g.count >= perSourceCap);
        const countLabel = typeof g.total === 'number' && g.total > g.count ? `${g.count}/${g.total}` : `${g.count}`;
        const jumpBtn = hitSourceCap
          ? `<button type="button" class="aav-group-more-btn" data-jump-src="${esc(g.source)}">${esc(t('viewAllInSource'))}</button>`
          : '';
        const hdr = `<div class="aav-group-hdr"><span>${esc(g.label)}</span><span class="aav-group-hdr-right"><span>${countLabel} · ${esc(g.engine)}${truncSuffix}</span>${jumpBtn}</span></div>`;
        const rows = g.items.map(it => renderSessionCardHtml(it, g.source, Boolean(state.q))).join('');
        return hdr + rows;
      }).join('') + nudgeHtml;
      listEl.querySelectorAll('.item').forEach(el => {
        el.addEventListener('click', () => openSession(el.dataset.src, el.dataset.id));
      });
      listEl.querySelectorAll('[data-jump-src]').forEach(btn => {
        btn.addEventListener('click', () => selectSource(btn.dataset.jumpSrc));
      });
      bindNudgeButtons(listEl);
    } catch (err) {
      if (seq !== listReqSeq || state.activeSource !== '__all__' || err?.isAuth) return;
      const msg = err instanceof Error ? err.message : String(err);
      st.textContent = t('statusError', { err: msg });
      listEl.innerHTML = `<div class="aav-err-banner"><strong>${esc(t('queryErrorTitle'))}</strong><div>${esc(msg)}</div></div>`;
    }
  }

  async function loadList({ append = false } = {}) {
    const src = activeSourceObj();
    const listEl = $('list');
    const st = $('statusLine');
    if (!src) {
      resetSingleSourcePagination();
      st.textContent = '';
      listEl.innerHTML = `<div class="empty">${esc(t('noSources'))}</div>`;
      return;
    }

    if (!append) {
      resetSingleSourcePagination();
    } else {
      if (state.loadingMore || !state.listHasMore) return;
      state.loadingMore = true;
      const moreBtn = listEl.querySelector('#btnLoadMore');
      if (moreBtn) {
        moreBtn.disabled = true;
        moreBtn.textContent = t('loadingMore');
      }
    }

    const reqOffset = append ? state.listOffset : 0;
    const seq = ++listReqSeq;

    const params = new URLSearchParams();
    if (state.group) params.set('group', state.group);
    if (state.q) params.set('q', state.q);
    if (state.role && src.capabilities?.roleFilter) params.set('role', state.role);
    if (state.regex && src.capabilities?.regex) params.set('regex', '1');
    if (state.hideSettled && src.capabilities?.settledFilter) params.set('exclude_settled', '1');
    const { since, until } = getActiveDateBounds();
    if (since) params.set('since', since);
    if (until) params.set('until', until);
    params.set('limit', '150');
    if (reqOffset > 0) params.set('offset', String(reqOffset));

    if (!append) st.textContent = t('loading');
    try {
      const r = await apiFetch(`/api/sources/${encodeURIComponent(src.id)}/sessions?` + params.toString(), beginListRequest());
      const data = await readApiJson(r);
      if (seq !== listReqSeq || state.activeSource !== src.id) return;
      const pageItems = data.items || [];
      if (append) {
        const seenIds = new Set(state.listItems.map(x => x.id));
        for (const it of pageItems) {
          if (!seenIds.has(it.id)) {
            seenIds.add(it.id);
            state.listItems.push(it);
          }
        }
        state.listOffset = reqOffset + pageItems.length;
      } else {
        state.listItems = [...pageItems];
        state.listOffset = pageItems.length;
      }
      const items = state.listItems;
      state.listTotal = typeof data.total === 'number' ? data.total : items.length;
      state.listHasMore = Boolean(data.hasMore) && pageItems.length > 0;
      state.loadingMore = false;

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

      const showPagedCount = state.listHasMore || state.listTotal > items.length;
      let statusTxt = isSearch
        ? (showPagedCount
            ? t('statusSearchPaged', { q: state.q, engine: data.engine || 'scan', shown: items.length, total: state.listTotal })
            : t('statusSearch', { q: state.q, engine: data.engine || 'scan', n: items.length }))
        : (showPagedCount
            ? t('statusListPaged', { shown: items.length, total: state.listTotal })
            : t('statusList', { n: items.length }));
      if (runtimeFallback) statusTxt += t('statusIndexFallback');
      if (data.regexFieldCapped) statusTxt += t('statusRegexFieldCapped');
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
        const zeroScanCapHtml = data.truncated
          ? `<div class="aav-scan-cap-note" role="status">${esc(t('scanCapZeroNote'))}</div>`
          : '';
        const zeroRegexCapHtml = data.regexFieldCapped
          ? `<div class="aav-scan-cap-note" role="status">${esc(t('regexFieldCappedZeroNote'))}</div>`
          : '';
        listEl.innerHTML = `<div class="empty">${esc(isSearch ? t('noResults') : t('noSessions'))}</div>` + diagHtml + zeroScanCapHtml + zeroRegexCapHtml + nudgeHtml;
        bindNudgeButtons(listEl);
        return;
      }

      const loadMoreHtml = state.listHasMore
        ? `<div class="aav-load-more-wrap"><button type="button" id="btnLoadMore" class="aav-load-more-btn" data-load-more="1">${esc(t('loadMore', { shown: items.length, total: state.listTotal }))}</button></div>`
        : '';
      const scanCapNoteHtml = !state.listHasMore && data.truncated
        ? `<div class="aav-scan-cap-note" role="status">${esc(t('scanCapFooterNote', { shown: items.length }))}</div>`
        : '';

      listEl.innerHTML = items.map(it => renderSessionCardHtml(it, src.id, data.mode === 'search')).join('') + loadMoreHtml + scanCapNoteHtml + nudgeHtml;
      listEl.querySelectorAll('.item').forEach(el => {
        el.addEventListener('click', () => openSession(src.id, el.dataset.id));
      });
      listEl.querySelectorAll('[data-load-more]').forEach(btn => {
        btn.addEventListener('click', () => loadList({ append: true }));
      });
      bindNudgeButtons(listEl);
    } catch (err) {
      if (seq !== listReqSeq || state.activeSource !== src.id || err?.isAuth) return;
      state.loadingMore = false;
      const msg = err instanceof Error ? err.message : String(err);
      if (append && state.listItems.length > 0) {
        const moreBtn = listEl.querySelector('#btnLoadMore');
        if (moreBtn) {
          moreBtn.disabled = false;
          moreBtn.textContent = t('loadMore', { shown: state.listItems.length, total: state.listTotal });
        }
        showToast(msg);
        return;
      }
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
        const rawPromptTs = m.createdAt || '';
        prompts.push({
          idx,
          num: prompts.length + 1,
          text: txt.slice(0, 90),
          ts: fmtBrowserTime(rawPromptTs, { seconds: false }),
          tsTitle: fmtBrowserTimeTitle(rawPromptTs),
        });
      }
    });
    if (!prompts.length) {
      listEl.innerHTML = `<div class="empty" style="padding:18px 8px;font-size:12px">${esc(t('outlineEmpty'))}</div>`;
      return;
    }
    listEl.innerHTML = prompts.map(p => `
      <div class="aav-outline-item" role="button" tabindex="0" data-midx="${p.idx}">
        <span class="aav-outline-num">#${p.num}</span>${esc(p.text)}
        ${p.ts ? `<span class="aav-outline-ts"${p.tsTitle ? ` title="${esc(p.tsTitle)}"` : ''}>${esc(p.ts)}</span>` : ''}
      </div>
    `).join('');
    listEl.querySelectorAll('.aav-outline-item').forEach(el => {
      el.addEventListener('click', () => {
        const target = $('messages').querySelector(`article[data-msg-idx="${el.dataset.midx}"]`);
        if (target) {
          revealMessage(target);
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

  function revealMessage(node) {
    for (let parent = node.closest?.('details'); parent; parent = parent.parentElement?.closest('details')) {
      parent.open = true;
    }
  }

  function focusInFindHit(delta) {
    if (!state.inFindHits.length) return;
    state.inFindHits.forEach(h => h.classList.remove('vk-find-cur'));
    state.inFindIdx = (state.inFindIdx + delta + state.inFindHits.length) % state.inFindHits.length;
    const cur = state.inFindHits[state.inFindIdx];
    cur.classList.add('vk-find-cur');
    revealMessage(cur);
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
          revealMessage(target);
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
    renderedSessionViewSeq = 0;
    setHelpModeUI(normalizedKey);
    updateStarButton();
    setViewerSettledBadge(false);
    setViewerIndexTruncatedBadge(false);
    global.ViewerKit.syncUrlParams({ doc: normalizedKey, session: null, sessionSource: null });
    $('viewerHead').classList.remove('vk-hidden');
    const defaultFiles = { guide: 'docs/USER-GUIDE.md', manual: 'docs/MANUAL.md', readme: 'README.md' };
    $('vSub').textContent = `v${state.health?.version || '0.3.1'} · ${defaultFiles[normalizedKey]}`;
    $('vSub').title = '';
    $('btnBrowseWs').classList.add('vk-hidden');
    $('btnRecall').classList.add('vk-hidden');
    $('recallRestartWrap').classList.add('vk-hidden');
    $('btnCopyId').classList.add('vk-hidden');
    $('btnResume')?.classList.add('vk-hidden');
    setExportControlsVisible(false);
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
          { onOpenThread: (tid, source = 't3') => openLinkedSession(source, tid) },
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

  async function openSession(sourceId, sid, { preserveScroll = false, suppressErrorToast = false } = {}) {
    const viewSeq = ++mainViewReqSeq;
    const prevScrollTop = preserveScroll ? ($('messages')?.scrollTop || 0) : 0;
    setHelpModeUI(null);
    state.selectedId = sid;
    state.selectedSource = sourceId;
    document.querySelectorAll('#list .item').forEach(el => {
      el.classList.toggle('active', el.dataset.id === sid && (!sourceId || el.dataset.src === sourceId));
    });
    document.querySelectorAll?.('#activeTasksList [data-active-task-id]')?.forEach?.(el => {
      el.classList.toggle('active', el.dataset.activeTaskId === sid && (!sourceId || el.dataset.activeTaskSrc === sourceId));
    });
    let d;
    try {
      const r = await apiFetch(`/api/sources/${encodeURIComponent(sourceId)}/sessions/${encodeURIComponent(sid)}`);
      d = await readApiJson(r);
    } catch (err) {
      if (viewSeq !== mainViewReqSeq) return { ok: false, stale: true };
      const msg = err instanceof Error ? err.message : String(err);
      if (
        state.lastSession &&
        !state.viewingHelp &&
        state.selectedId === state.lastSession.id &&
        (!state.selectedSource || state.selectedSource === state.lastSession.source)
      ) {
        renderedSessionViewSeq = viewSeq;
      }
      if (!err?.isAuth && !suppressErrorToast) showToast(msg);
      return { ok: false, error: msg, isAuth: Boolean(err?.isAuth), viewSeq };
    }
    if (viewSeq !== mainViewReqSeq) return { ok: false, stale: true, viewSeq };

    const trackedTask = state.activeTasksMap?.get(`${sourceId}:${sid}`);
    if (trackedTask) {
      d._lastPolledTaskSig = taskProgressSig(trackedTask);
    } else if (d.activeRun) {
      const lastStep = Array.isArray(d.activeRun.steps) && d.activeRun.steps.length
        ? d.activeRun.steps[d.activeRun.steps.length - 1]
        : null;
      d._lastPolledTaskSig = taskProgressSig({
        ...d.activeRun,
        latestAction: lastStep?.summary || (d.activeRun.pendingKind ? `⏸ ${d.activeRun.pendingKind}` : ''),
        draftUpdatedAt: d.activeRun.streamingDraft?.updatedAt || '',
        draftLength: d.activeRun.streamingDraft?.text?.length || 0,
      });
    }
    state.lastSession = d;
    renderedSessionViewSeq = viewSeq;
    const viewSrc = state.activeSource || sourceId;
    global.ViewerKit.syncUrlParams({
      source: viewSrc,
      session: sid,
      sessionSource: viewSrc !== sourceId ? sourceId : null,
      doc: null,
    });

    $('viewerHead').classList.remove('vk-hidden');
    $('vTitle').textContent = d.title;
    setViewerSettledBadge(Boolean(d.settled), d.settledAt || '');
    setViewerIndexTruncatedBadge(Boolean(d.indexTruncated));
    const sessionRangeTxt = fmtBrowserTimeRange(d.createdAt, d.updatedAt);
    const sessionRangeTips = [fmtBrowserTimeTitle(d.createdAt), fmtBrowserTimeTitle(d.updatedAt)].filter(Boolean);
    $('vSub').textContent = [
      d.source,
      d.group,
      d.id,
      d.provider,
      sessionRangeTxt,
      `${(d.messages || []).length} msgs`,
    ].filter(Boolean).join(' · ');
    $('vSub').title = sessionRangeTips.length ? [...new Set(sessionRangeTips)].join(' ~ ') : '';

    updateStarButton();
    $('btnOutline').classList.remove('vk-hidden');
    $('btnInFind').classList.remove('vk-hidden');
    $('btnCopyId').classList.remove('vk-hidden');
    setExportControlsVisible(true);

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

    const resume = $('btnResume');
    if (resume) {
      const prefix = sourceId === 'claude' ? 'claude --resume ' : sourceId === 'codex' ? 'codex resume ' : '';
      const canResume = prefix && d.resumeCommand === prefix + d.id && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(d.id);
      resume.classList.toggle('vk-hidden', !canResume);
      resume.onclick = canResume ? async () => {
        try {
          await navigator.clipboard.writeText(d.resumeCommand);
          showToast(t('resumeCopied'));
        } catch { showToast(t('copyFailed')); }
      } : null;
    }
    $('btnCopyId').onclick = () => {
      navigator.clipboard?.writeText(d.id);
      showToast(t('copiedId'));
    };
    $('btnExport').onclick = () => {
      const qs = new URLSearchParams();
      if (!state.exportOpts.frontmatter) qs.set('frontmatter', '0');
      if (!state.exportOpts.timestamps) qs.set('timestamps', '0');
      const suffix = qs.toString();
      global.location.href = `/api/sources/${encodeURIComponent(sourceId)}/sessions/${encodeURIComponent(sid)}/export.md${suffix ? '?' + suffix : ''}`;
    };

    const box = $('messages');
    const msgs = d.messages || [];
    renderOutline(msgs);
    if (!msgs.length && !d.activeRun) {
      box.innerHTML = `<div class="empty">${esc(t('noSessions'))}</div>`;
      syncActiveTicker();
      return;
    }

    const baseDir = d.workspace && (d.workspace.startsWith('/') || /^[A-Za-z]:[\\/]/.test(d.workspace)) ? d.workspace : '';
    const articles = msgs.map((m, idx) => {
      const rendered = global.ViewerKit.renderMarkdownHtml(m.text, {
        repositoryRefs: true,
        breaks: sourceId === 't3',
        baseDir,
        highlightQuery: state.q,
        isRegex: state.regex,
      });
      const hasValidUpdatedAt = m.updatedAt && !Number.isNaN(Date.parse(m.updatedAt));
      const rawMsgTs = hasValidUpdatedAt ? m.updatedAt : m.createdAt || '';
      const msgTs = fmtBrowserTime(rawMsgTs, { seconds: true });
      const msgStartTip = m.createdAt && m.createdAt !== rawMsgTs ? fmtBrowserTimeTitle(m.createdAt) : '';
      const msgEndTip = fmtBrowserTimeTitle(rawMsgTs);
      const msgTsTip = msgStartTip && msgEndTip ? `${msgStartTip} ~ ${msgEndTip}` : msgEndTip;
      return `
        <article class="msg vk-readable-center ${m.role === 'user' ? 'user' : 'assistant'}" data-msg-idx="${idx}">
          <div class="msg-head">
            <span class="msg-role">${esc(m.role)}</span>
            ${msgTs ? `<span class="msg-ts"${msgTsTip ? ` title="${esc(msgTsTip)}"` : ''}>${esc(msgTs)}</span>` : ''}
          </div>
          <div class="msg-body vk-md">${rendered.html}</div>
        </article>
      `;
    });
    let msgsHtml = '';
    let turn = 0;
    let inTurn = false;
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (m.role === 'user' && msgs.length >= 20) {
        if (inTurn) msgsHtml += '</details>';
        msgsHtml += `<details class="reader-turn" open><summary>${esc(t('turnLabel', { n: ++turn }))}</summary>`;
        inTurn = true;
      }
      if (sourceId === 't3' && m.role === 'assistant' && m.runId) {
        const start = i;
        while (msgs[i + 1]?.role === 'assistant' && msgs[i + 1].runId === m.runId) i++;
        if (start < i) {
          msgsHtml += `<details class="turn-progress"><summary>${esc(t('turnProgress'))} (${i - start})</summary>${articles.slice(start, i).join('')}</details>`;
        }
      }
      msgsHtml += articles[i];
    }
    if (inTurn) msgsHtml += '</details>';

    let activeBannerHtml = '';
    if (d.activeRun) {
      const ar = d.activeRun;
      const stateKey = ar.state === 'waiting' ? 'activeWaiting' : ar.state === 'queued' ? 'activeQueued' : 'activeRunning';
      const parentBtnHtml = d.isSubagent && d.parentThreadId
        ? `<button type="button" class="aav-parent-btn" id="btnOpenParentThread" data-parent-tid="${esc(d.parentThreadId)}">${esc(t('activeParentBtn'))}</button>`
        : '';
      const stepsHtml = Array.isArray(ar.steps) && ar.steps.length
        ? `<div class="aav-active-steps">
             <div class="aav-active-steps-title">${esc(t('activeStepsTitle'))}</div>
             ${ar.steps.map(st => `
               <div class="aav-active-step">
                 <span class="badge">${esc(st.status || '')}</span>
                 <span>${esc(st.summary || '')}</span>
               </div>
             `).join('')}
           </div>`
        : '';
      const draftRendered = ar.streamingDraft?.text
        ? global.ViewerKit.renderMarkdownHtml(ar.streamingDraft.text, { repositoryRefs: true, breaks: sourceId === 't3', baseDir })
        : null;
      const draftHtml = draftRendered
        ? `<div class="aav-streaming-draft">
             <div class="aav-streaming-head">${esc(t('activeStreamingDraft'))}</div>
             <div class="msg-body vk-md">${draftRendered.html}</div>
           </div>`
        : '';
      const started = ar.startedAt || ar.requestedAt || '';
      activeBannerHtml = `
        <section class="aav-active-run-banner vk-readable-center${ar.stale ? ' stale' : ''}" id="activeRunBanner">
          <div class="aav-active-run-head">
            <div class="aav-active-run-title">
              <span class="aav-pulse-dot state-${esc(ar.state || 'running')}" aria-hidden="true"></span>
              <strong>${esc(t('activeRunBannerTitle'))}</strong>
              <span class="badge aav-live-badge ${ar.state === 'waiting' ? 'waiting' : ''}">${esc(t(stateKey))}</span>
              ${ar.stale ? `<span class="badge warn">${esc(t('activeStale'))}</span>` : ''}
              ${ar.pendingKind ? `<span class="badge warn">${esc(ar.pendingKind)}</span>` : ''}
              ${ar.queuedCount > 0 ? `<span class="badge">${esc(t('activeQueuedSuffix', { n: ar.queuedCount }))}</span>` : ''}
            </div>
            <div class="aav-active-run-meta">
              ${ar.provider || ar.model ? `<span class="badge">${esc([ar.provider, ar.model].filter(Boolean).join(' / '))}</span>` : ''}
              <span class="badge aav-stopwatch" data-started-at="${esc(started)}">${esc(formatElapsed(started))}</span>
              ${parentBtnHtml}
            </div>
          </div>
          ${stepsHtml}
          ${draftHtml}
        </section>
      `;
    }

    box.innerHTML = msgsHtml + activeBannerHtml;
    const parentBtn = box.querySelector?.('#btnOpenParentThread');
    if (parentBtn && d.parentThreadId) {
      parentBtn.addEventListener('click', () => openLinkedSession('t3', d.parentThreadId));
    }

    global.ViewerKit.bindContainerInteractions(box, (fp, ln) => openFile(fp, ln, true), showToast, {
      onOpenThread: (tid, source = 't3') => openLinkedSession(source, tid),
      onOpenReference: reference => workbench.openFile(null, { reference, split: true }),
    });
    global.ViewerKit.renderMermaidIn(box);
    box.scrollTop = preserveScroll ? prevScrollTop : 0;
    syncActiveTicker();
    if (state.showInFind && $('inFindInp').value.trim()) runInSessionFind();
    return { ok: true, viewSeq };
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
      syncHealthAfterMcpCall(true);
      if (seq !== listReqSeq) return;
      state.mcpHits = j.hits || [];
      state.mcpTrace = j;
      $('statusLine').textContent = `${j.toolName} · ${state.mcpHits.length} hits · ${j.elapsedMs} ms`;
      renderMcpList(state.mcpHits);
    } catch (err) {
      if (!err?.isAuth) syncHealthAfterMcpCall(false);
      if (seq !== listReqSeq || state.activeSource !== '__mcp__' || err?.isAuth) return;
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
      onOpenThread: (tid, source = 't3') => openLinkedSession(source, tid),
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
    setViewerSettledBadge(false);
    setViewerIndexTruncatedBadge(false);
    $('viewerHead').classList.remove('vk-hidden');
    $('vTitle').textContent = hit.title || hit.path;
    $('vSub').textContent = `[${hit.repo}] ${hit.path}`;
    $('vSub').title = '';
    $('btnBrowseWs').classList.add('vk-hidden');
    $('btnRecall').classList.add('vk-hidden');
    $('recallRestartWrap').classList.add('vk-hidden');
    $('btnOutline').classList.add('vk-hidden');
    $('btnCopyId').classList.add('vk-hidden');
    $('btnResume')?.classList.add('vk-hidden');
    setExportControlsVisible(false);
    const box = $('messages');

    if (hit.inlineMarkdown && hit.path === 'mcp-response.md') {
      renderMarkdownDocumentInViewer(hit.inlineMarkdown);
      return;
    }

    box.innerHTML = `<div class="empty">${esc(t('loading'))}</div>`;
    let synced = false;
    try {
      const qs = new URLSearchParams({ repo: hit.repo || '', path: hit.path || '' });
      if (hit.uri) qs.set('uri', hit.uri);
      if (hit.normSid) qs.set('sid', hit.normSid);
      const r = await apiFetch('/api/mcp/doc?' + qs.toString());
      const j = await r.json();
      const ok = Boolean(r.ok && j?.ok);
      synced = true;
      syncHealthAfterMcpCall(ok);
      if (viewSeq !== mainViewReqSeq) return;
      if (!ok) throw new Error(j?.error || 'Failed to read doc');
      renderMarkdownDocumentInViewer(j.markdown);
    } catch (e) {
      if (!synced && !e?.isAuth) syncHealthAfterMcpCall(false);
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
    let synced = false;
    try {
      const r = await apiFetch(`/api/mcp/compare?q=${encodeURIComponent(q)}&scope=${encodeURIComponent(scope)}&max_results=15`);
      const data = await r.json();
      const ok = Boolean(r.ok && data?.ok);
      synced = true;
      syncHealthAfterMcpCall(ok);
      if (viewSeq !== mainViewReqSeq) return;
      if (!ok) throw new Error(data?.error || 'Compare failed');
      setHelpModeUI(null);
      state.lastSession = null;
      updateStarButton();
      setOutlineVisible(false);
      setViewerSettledBadge(false);
    setViewerIndexTruncatedBadge(false);
      $('viewerHead').classList.remove('vk-hidden');
      $('btnBrowseWs').classList.add('vk-hidden');
      $('btnRecall').classList.add('vk-hidden');
      $('recallRestartWrap').classList.add('vk-hidden');
      $('btnOutline').classList.add('vk-hidden');
      $('btnInFind').classList.add('vk-hidden');
      $('btnCopyId').classList.add('vk-hidden');
      $('btnResume')?.classList.add('vk-hidden');
      setExportControlsVisible(false);
      $('vTitle').textContent = `⚖️ 3-Way Hybrid RRF Comparison: "${q}"`;
      $('vSub').textContent = `FTS5 ${data.timings.docs}ms | Vector ${data.timings.semantic}ms | Hybrid ${data.timings.hybrid}ms`;
      $('vSub').title = '';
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
      if (!synced && !e?.isAuth) syncHealthAfterMcpCall(false);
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
    setViewerSettledBadge(false);
    setViewerIndexTruncatedBadge(false);
    $('viewerHead').classList.remove('vk-hidden');
    $('btnBrowseWs').classList.add('vk-hidden');
    $('btnRecall').classList.add('vk-hidden');
    $('recallRestartWrap').classList.add('vk-hidden');
    $('btnOutline').classList.add('vk-hidden');
    $('btnInFind').classList.add('vk-hidden');
    $('btnCopyId').classList.add('vk-hidden');
    $('btnResume')?.classList.add('vk-hidden');
    setExportControlsVisible(false);
    $('vTitle').textContent = '🔬 MCP JSON-RPC Inspector';
    $('vSub').textContent = `Transport: ${mcp.transport || 'stdio'} · Profile: ${mcp.profile || '-'} · tools/list: ${mcp.toolsListSupported ? 'supported' : 'guarded'}`;
    $('vSub').title = '';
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
      try {
        const r = await apiFetch('/api/mcp/call', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Archive-Viewer-CSRF': '1' },
          body: JSON.stringify({ name: $('dbgToolSel').value, arguments: args }),
        });
        let j = null;
        try {
          j = await r.json();
        } catch {
          j = { ok: false, error: `HTTP ${r.status}` };
        }
        const ok = Boolean(r.ok && j?.ok);
        syncHealthAfterMcpCall(ok);
        if (!ok) {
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
      } catch (e) {
        if (e?.isAuth) return;
        syncHealthAfterMcpCall(false);
        const msg = e instanceof Error ? e.message : String(e);
        $('dbgOut').innerHTML = `<div class="aav-err-banner"><strong>MCP Error</strong><div>${esc(msg)}</div></div>`;
      }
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
      (j.mcp?.configured
        ? ` · ${j.mcp.ready ? t('mcpOnline') : j.mcp.lastError ? t('mcpDisconnected') : t('mcpStandby')}`
        : '');
  }

  function fmtStatusTime(iso) {
    return fmtBrowserTime(iso, { seconds: true, fallback: '—' });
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
    const rawWarnings = [];
    if (li.degradedReason) rawWarnings.push(`[local-index] ${li.degradedReason}`);
    for (const s of sources) {
      if (s.error) rawWarnings.push(`[${s.id}] ${s.error}`);
      for (const e of s.recentErrors || []) rawWarnings.push(`[${s.id}] ${e}`);
      const idxSrc = li.sources?.[s.id];
      for (const e of idxSrc?.recentErrors || []) rawWarnings.push(`[index:${s.id}] ${e}`);
    }
    if (j?.mcp?.lastError) rawWarnings.push(`[mcp] ${j.mcp.lastError}`);
    const warnings = [...new Set(rawWarnings)];

    const mcp = j?.mcp || {};
    const mcpStateText = mcp.ready ? t('mcpOnline') : mcp.lastError ? t('statusMcpError') : t('mcpStandby');
    const mcpProfileText = `${mcp.profileLabel || mcp.profile || 'auto'} (${mcp.transport || 'stdio'})`;
    const mcpToolCount = String(Array.isArray(mcp.discoveredTools) ? mcp.discoveredTools.length : 0);
    const mcpReconnectBtnHtml = (!mcp.ready || mcp.lastError)
      ? `<div style="margin-top:8px"><button class="vk-btn" id="aavStatusMcpReconnect" type="button">${esc(t('statusMcpReconnect'))}</button></div>`
      : '';
    const mcpSectionHtml = !mcp.configured
      ? `<div style="font-size:12px;color:var(--muted)">${esc(t('statusMcpUnconfigured'))}</div>`
      : `<div class="aav-status-kv">
          <span class="k">${esc(t('statusIndexState'))}</span><span class="v">${esc(mcpStateText)}</span>
          <span class="k">${esc(t('statusMcpProfile'))}</span><span class="v">${esc(mcpProfileText)}</span>
          <span class="k">${esc(t('statusMcpTools'))}</span><span class="v">${esc(mcpToolCount)}</span>
        </div>${mcp.lastError ? `<div class="aav-status-err">${esc(mcp.lastError)}</div>` : ''}${mcpReconnectBtnHtml}`;

    const srcRows = sources
      .map(s => {
        const idxSrc = li.sources?.[s.id];
        const skipped = Number(s.skippedCount || 0) + Number(idxSrc?.skipped || 0);
        const lastTs = idxSrc?.lastSyncAt || s.lastScanAt || '—';
        const lastTsTip = fmtBrowserTimeTitle(lastTs);
        return `<tr>
          <td>${esc(s.label || s.id)}</td>
          <td>${esc(String(s.count ?? 0))}${s.truncated ? ' ⚠' : ''}</td>
          <td>${skipped > 0 ? `<span style="color:var(--warn)">${esc(String(skipped))}</span>` : '0'}</td>
          <td style="font-family:var(--mono);font-size:11px"${lastTsTip ? ` title="${esc(lastTsTip)}"` : ''}>${esc(fmtStatusTime(lastTs))}</td>
        </tr>`;
      })
      .join('');

    const lastSyncTip = li.lastSyncAt ? fmtBrowserTimeTitle(li.lastSyncAt) : '';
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
          <span class="k">${esc(t('statusLastSync'))}</span><span class="v"${lastSyncTip ? ` title="${esc(lastSyncTip)}"` : ''}>${esc(li.lastSyncAt ? fmtStatusTime(li.lastSyncAt) : t('statusNeverSynced'))}</span>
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
      <div class="aav-status-sec" id="aavStatusMcpSec">
        <h4>${esc(t('statusMcpTitle'))}</h4>
        ${mcpSectionHtml}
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
      <div class="vk-modal aav-status-modal" id="aavStatusDialog" role="dialog" aria-modal="true" aria-labelledby="aavStatusModalTitle" aria-label="${esc(t('statusModalTitle'))}">
        <h3 id="aavStatusModalTitle">${esc(t('statusModalTitle'))}</h3>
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
    const doMcpReconnect = async btn => {
      const reqId = ++modalReqSeq;
      if (btn) {
        btn.disabled = true;
        btn.textContent = t('statusMcpReconnecting');
      }
      let nextMcp = null;
      try {
        const r = await apiFetch('/api/mcp/reconnect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Archive-Viewer-CSRF': '1' },
        });
        const j = await r.json().catch(() => null);
        if (j?.mcp) nextMcp = j.mcp;
        if (!r.ok || !j?.ok) showToast(j?.error || `HTTP ${r.status}`);
      } catch (e) {
        if (!e?.isAuth) {
          showToast(e instanceof Error ? e.message : String(e));
        }
      }
      if (reqId !== modalReqSeq) return;
      if (nextMcp && state.health) {
        state.health = { ...state.health, mcp: nextMcp };
        updateHealthBadge(state.health);
        if (wrap.isConnected) renderStatusModalContent(bodyEl, state.health);
      } else if (wrap.isConnected) {
        await doRefresh();
      }
    };
    bodyEl.addEventListener('click', ev => {
      const btn = ev.target?.closest?.('#aavStatusMcpReconnect');
      if (btn && !btn.disabled) doMcpReconnect(btn);
    });
    $('aavStatusRefresh').addEventListener('click', doRefresh);
    $('aavStatusClose').addEventListener('click', () => wrap.remove());
    wrap.addEventListener('click', ev => { if (ev.target === wrap) wrap.remove(); });
    $('aavStatusClose')?.focus?.();
    doRefresh();
  }

  function stopMcpStandbyPoll() {
    if (mcpStandbyTimer) {
      clearTimeout(mcpStandbyTimer);
      mcpStandbyTimer = null;
    }
  }

  function syncMcpStandbyPoll(j, { reset = false } = {}) {
    if (reset) {
      stopMcpStandbyPoll();
      mcpStandbyAttempt = 0;
    }
    if (!j?.mcp?.configured || j.mcp.ready) {
      stopMcpStandbyPoll();
      mcpStandbyAttempt = 0;
      return;
    }
    if (document.hidden || mcpStandbyTimer || mcpStandbyAttempt >= MCP_STANDBY_DELAYS_MS.length) {
      return;
    }
    const delay = MCP_STANDBY_DELAYS_MS[mcpStandbyAttempt++];
    mcpStandbyTimer = setTimeout(() => {
      mcpStandbyTimer = null;
      if (document.hidden) return;
      refreshHealth().catch(() => {});
    }, delay);
    mcpStandbyTimer?.unref?.();
  }

  function syncHealthAfterMcpCall(succeeded) {
    const mcp = state.health?.mcp;
    if (!mcp?.configured) return;
    if (succeeded) {
      if (!mcp.ready || Boolean(mcp.lastError)) {
        refreshHealth().catch(() => {});
      }
    } else if (mcp.ready || !mcp.lastError) {
      refreshHealth().catch(() => {});
    }
  }

  async function refreshHealth() {
    const seq = ++healthReqSeq;
    let j;
    try {
      const r = await apiFetch('/api/health');
      j = await readApiJson(r);
    } catch (err) {
      if (seq === healthReqSeq && !err?.isAuth) {
        syncMcpStandbyPoll(state.health);
      }
      throw err;
    }
    if (seq !== healthReqSeq) return;
    state.health = j;
    updateHealthBadge(j);
    if ($('aavStatusModal') && $('aavStatusBody')) {
      renderStatusModalContent($('aavStatusBody'), j);
    }
    renderSourceBar();
    syncToolbarControls();
    syncMcpStandbyPoll(j);
  }

  async function hotReloadAll({ silentToast = false } = {}) {
    const btn = $('btnReload');
    btn.disabled = true;
    ++healthReqSeq;
    stopMcpStandbyPoll();
    try {
      const r = await apiFetch('/api/admin/reload', {
        method: 'POST',
        headers: { 'X-Archive-Viewer-CSRF': '1' },
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'Reload failed');
      ++healthReqSeq;
      state.health = j;
      updateHealthBadge(j);
      if ($('aavStatusModal') && $('aavStatusBody')) {
        renderStatusModalContent($('aavStatusBody'), j);
      }
      renderSourceBar();
      syncToolbarControls();
      syncMcpStandbyPoll(j, { reset: true });
      const srcRes = await apiFetch('/api/sources');
      const srcJson = await readApiJson(srcRes);
      state.sources = srcJson.sources || [];
      await global.ViewerKit.preloadRoots();
      if (fileBrowser) await fileBrowser.loadRoots();
      renderSourceBar();
      syncToolbarControls();
      if (state.activeSource === '__all__') await loadCrossSourceList();
      else if (state.activeSource === '__starred__') renderStarredList();
      else if (state.activeSource && !['__mcp__', '__addon__'].includes(state.activeSource)) {
        await refreshSingleSourceGroupsAndList(state.activeSource);
      }
      if (canAutoRefreshRenderedSession() && state.sources.some(s => s.id === state.lastSession.source)) {
        await openSession(state.lastSession.source, state.lastSession.id, { preserveScroll: true });
      }
      if (hasActiveTasksCapability()) {
        await pollActiveTasks({ refreshOpen: false });
      } else {
        stopActivePolling();
        const prevMap = state.activeTasksMap;
        state.activeTasks = [];
        state.activeTasksMap = new Map();
        renderActiveTasksPanel();
        syncSessionListLiveBadges(prevMap);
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
    loadActivePanelPref();
    loadExportOpts();
    loadHideSettledPref();
    const [healthRes, srcRes] = await Promise.all([apiFetch('/api/health'), apiFetch('/api/sources')]);
    state.health = await healthRes.json();
    state.sources = (await srcRes.json()).sources || [];
    await global.ViewerKit.preloadRoots();
    updateHealthBadge(state.health);
    syncMcpStandbyPoll(state.health, { reset: true });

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
    if (hasActiveTasksCapability()) {
      await pollActiveTasks({ refreshOpen: false });
    }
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
  bindKeyboardActivate($('activeTasksList'), '[data-active-task-id]');

  function initGroupResizer() {
    const bar = $('groupBar');
    const resizer = $('groupResizer');
    const pane = $('paneSessions');
    if (!bar || !resizer || !pane) return;

    const RESERVED_LIST_H = 100;
    function getMaxGroupBarH() {
      const paneH = typeof pane.getBoundingClientRect === 'function' ? pane.getBoundingClientRect().height : 0;
      if (!(paneH > 0)) return 600;
      const statusEl = $('statusLine');
      const statusH = typeof statusEl?.getBoundingClientRect === 'function' ? statusEl.getBoundingClientRect().height : 28;
      const resizerH = typeof resizer.getBoundingClientRect === 'function' ? resizer.getBoundingClientRect().height : 5;
      const byRatio = Math.floor(paneH * 0.72);
      const byReserve = Math.floor(paneH - statusH - resizerH - RESERVED_LIST_H);
      return Math.max(MIN_GROUP_BAR_MAX_H, Math.min(byRatio, byReserve));
    }

    function applyHeight(px, persist = false) {
      const maxH = getMaxGroupBarH();
      const clamped = Math.max(MIN_GROUP_BAR_MAX_H, Math.min(maxH, Math.round(px)));
      bar.style.maxHeight = `${clamped}px`;
      resizer.setAttribute('aria-valuemax', String(maxH));
      resizer.setAttribute('aria-valuenow', String(clamped));
      if (persist) {
        try { localStorage.setItem(GROUP_BAR_MAX_H_KEY, String(clamped)); } catch {}
      }
    }

    function syncGroupBarHeight() {
      let target = DEFAULT_GROUP_BAR_MAX_H;
      try {
        const saved = Number(localStorage.getItem(GROUP_BAR_MAX_H_KEY));
        if (Number.isFinite(saved) && saved >= MIN_GROUP_BAR_MAX_H) target = saved;
      } catch {}
      applyHeight(target, false);
    }

    function resetHeight() {
      try { localStorage.removeItem(GROUP_BAR_MAX_H_KEY); } catch {}
      applyHeight(DEFAULT_GROUP_BAR_MAX_H, false);
    }

    syncGroupBarHeight();

    let activePointerId = null;
    let startY = 0;
    let startH = DEFAULT_GROUP_BAR_MAX_H;

    resizer.addEventListener('pointerdown', ev => {
      if (ev.button !== undefined && ev.button !== 0) return;
      if (activePointerId !== null) return;
      ev.preventDefault();
      activePointerId = ev.pointerId ?? 0;
      startY = ev.clientY;
      startH = (typeof bar.getBoundingClientRect === 'function' ? bar.getBoundingClientRect().height : 0) || DEFAULT_GROUP_BAR_MAX_H;
      resizer.classList.add('dragging');
      try { resizer.setPointerCapture?.(activePointerId); } catch {}
      document.body.style.cursor = 'row-resize';
    });

    const dragTarget = typeof global.addEventListener === 'function' ? global : document;
    dragTarget?.addEventListener?.('pointermove', ev => {
      if (activePointerId === null) return;
      if (ev.pointerId !== undefined && ev.pointerId !== activePointerId) return;
      applyHeight(startH + (ev.clientY - startY), false);
    });

    function stopDrag(ev) {
      if (activePointerId === null) return;
      if (ev?.pointerId !== undefined && ev.pointerId !== activePointerId) return;
      try { resizer.releasePointerCapture?.(activePointerId); } catch {}
      activePointerId = null;
      resizer.classList.remove('dragging');
      document.body.style.cursor = '';
      const parsed = parseFloat(bar.style.maxHeight);
      if (Number.isFinite(parsed) && parsed >= MIN_GROUP_BAR_MAX_H) {
        applyHeight(parsed, true);
      }
    }

    dragTarget?.addEventListener?.('pointerup', stopDrag);
    dragTarget?.addEventListener?.('pointercancel', stopDrag);
    resizer.addEventListener('lostpointercapture', stopDrag);
    dragTarget?.addEventListener?.('resize', syncGroupBarHeight);
    if (typeof global.ResizeObserver === 'function') {
      const ro = new global.ResizeObserver(() => syncGroupBarHeight());
      ro.observe(pane);
      const statusEl = $('statusLine');
      if (statusEl) ro.observe(statusEl);
    }

    resizer.addEventListener('dblclick', resetHeight);
    resizer.addEventListener('keydown', ev => {
      const cur = parseFloat(bar.style.maxHeight) || (typeof bar.getBoundingClientRect === 'function' ? bar.getBoundingClientRect().height : 0) || DEFAULT_GROUP_BAR_MAX_H;
      const step = ev.shiftKey ? 48 : 16;
      if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        applyHeight(cur - step, true);
      } else if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        applyHeight(cur + step, true);
      } else if (ev.key === 'Home') {
        ev.preventDefault();
        applyHeight(MIN_GROUP_BAR_MAX_H, true);
      } else if (ev.key === 'End') {
        ev.preventDefault();
        applyHeight(getMaxGroupBarH(), true);
      } else if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        resetHeight();
      }
    });
  }
  initGroupResizer();

  $('activeTasksToggle')?.addEventListener('click', () => {
    state.activePanelCollapsed = !state.activePanelCollapsed;
    saveActivePanelPref();
    renderActiveTasksPanel();
  });

  $('btnExportOpts')?.addEventListener('click', ev => {
    ev.stopPropagation();
    const menu = $('exportOptsMenu');
    if (!menu) return;
    const isHidden = menu.classList.toggle('vk-hidden');
    $('btnExportOpts')?.setAttribute('aria-expanded', isHidden ? 'false' : 'true');
  });

  $('chkExportFm')?.addEventListener('change', () => {
    state.exportOpts.frontmatter = Boolean($('chkExportFm')?.checked);
    saveExportOpts();
  });

  $('chkExportTs')?.addEventListener('change', () => {
    state.exportOpts.timestamps = Boolean($('chkExportTs')?.checked);
    saveExportOpts();
  });

  document.addEventListener('click', ev => {
    const menu = $('exportOptsMenu');
    const group = $('exportGroup');
    if (!menu || menu.classList.contains('vk-hidden')) return;
    if (group?.contains?.(ev.target)) return;
    menu.classList.add('vk-hidden');
    $('btnExportOpts')?.setAttribute('aria-expanded', 'false');
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopActivePolling();
      stopMcpStandbyPoll();
    } else {
      if (hasActiveTasksCapability()) {
        pollActiveTasks().catch(() => {});
      }
      if (state.health?.mcp?.configured && !state.health?.mcp?.ready) {
        syncMcpStandbyPoll(state.health, { reset: true });
      }
    }
  });

  document.querySelectorAll('.side-tab').forEach(el => {
    el.addEventListener('click', () => switchSidebar(el.dataset.side));
  });
  $('btnSearch').addEventListener('click', triggerSearch);
  $('q').addEventListener('keydown', e => { if (e.key === 'Enter') triggerSearch(); });
  $('role').addEventListener('change', triggerSearch);
  $('regex').addEventListener('change', triggerSearch);
  $('hideSettled')?.addEventListener('change', async () => {
    state.hideSettled = Boolean($('hideSettled')?.checked);
    saveHideSettledPref();
    if (state.activeSource === '__all__') {
      await loadCrossSourceList();
    } else if (state.activeSource === '__starred__') {
      renderStarredList();
    } else if (state.activeSource && !['__mcp__', '__addon__'].includes(state.activeSource)) {
      await refreshSingleSourceGroupsAndList(state.activeSource);
    }
  });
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
    if ($('aavStatusModal')) {
      $('aavStatusDialog')?.setAttribute('aria-label', t('statusModalTitle'));
      if ($('aavStatusModalTitle')) $('aavStatusModalTitle').textContent = t('statusModalTitle');
      if ($('aavStatusRefresh')) $('aavStatusRefresh').textContent = t('statusRefresh');
      if ($('aavStatusClose')) $('aavStatusClose').textContent = t('statusClose');
      if ($('aavStatusBody') && state.health) renderStatusModalContent($('aavStatusBody'), state.health);
    }
    renderActiveTasksPanel();
    renderSourceBar();
    if (state.activeSource === '__addon__') {
      if (!state.viewingHelp) openAddonOnboarding();
    }
    else if (state.activeSource === '__all__') loadCrossSourceList();
    else if (state.activeSource === '__starred__') renderStarredList();
    else if (state.activeSource && state.activeSource !== '__mcp__') {
      refreshSingleSourceGroupsAndList(state.activeSource);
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
      const expMenu = $('exportOptsMenu');
      if (expMenu && !expMenu.classList.contains('vk-hidden')) {
        expMenu.classList.add('vk-hidden');
        $('btnExportOpts')?.setAttribute('aria-expanded', 'false');
        return;
      }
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
