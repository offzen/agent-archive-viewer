import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';

import { createT3Adapter } from '../lib/sources/t3-adapter.mjs';
import { createMarkdownAdapter } from '../lib/sources/markdown-adapter.mjs';
import { buildAllowedRoots, resolveCanonicalPath } from '../lib/core/fs-browser.mjs';
import { createArchiveViewerServer } from '../lib/server.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function loadBrowserScripts(globals = {}) {
  const ctx = vm.createContext(globals);
  ctx.window = ctx;
  for (const name of ['i18n.js', 'file-viewer.js']) {
    vm.runInContext(fs.readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8'), ctx, { filename: name });
  }
  return ctx;
}

test('BUG-12.1: Reader shows a valid completion timestamp and falls back to creation for an invalid one', async () => {
  const tmp = makeTempDir('aav-bug12-t3-');
  try {
    const dbPath = path.join(tmp, 'statev2.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE projection_projects (
        project_id TEXT PRIMARY KEY,
        title TEXT,
        workspace_root TEXT,
        deleted_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT,
        title TEXT,
        default_provider TEXT,
        created_at TEXT,
        updated_at TEXT,
        deleted_at TEXT,
        archived_at TEXT,
        payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_messages (
        message_id TEXT PRIMARY KEY,
        thread_id TEXT,
        role TEXT,
        created_at TEXT,
        updated_at TEXT,
        streaming INTEGER,
        payload_json TEXT
      );
    `);
    db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p1', 'Proj', tmp);
    db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)').run(
      't1',
      'p1',
      'Long Turn Thread',
      'codex',
      '2026-12-04T10:00:00.000Z',
      '2026-12-04T10:15:00.000Z',
      '{}',
    );
    db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, 0, ?)').run(
      'm1',
      't1',
      'assistant',
      '2026-12-04T10:01:00.000Z',
      '2026-12-04T10:15:00.000Z',
      JSON.stringify({ text: 'Completed after 14 minutes.' }),
    );
    db.close();

    const t3 = createT3Adapter({ dbPath });
    const detail = t3.getSessionDetail('t1');
    assert.ok(detail && detail.messages.length === 1);
    assert.equal(detail.messages[0].createdAt, '2026-12-04T10:01:00.000Z');
    assert.equal(detail.messages[0].updatedAt, '2026-12-04T10:15:00.000Z');

    const message = detail.messages[0];
    const elements = new Map();
    const makeElement = () => ({
      classList: { add() {}, remove() {}, toggle() {} },
      dataset: {},
      options: Array.from({ length: 5 }, () => ({})),
      setAttribute() {},
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
    });
    const ctx = loadBrowserScripts({
      document: {
        createElement: makeElement,
        getElementById(id) {
          if (!elements.has(id)) elements.set(id, makeElement());
          return elements.get(id);
        },
        querySelectorAll: () => [],
      },
      fetch: async () => ({
        ok: true,
        json: async () => ({ ...detail, messages: [message, { ...message, updatedAt: 'invalid timestamp' }] }),
      }),
    });
    ctx.ViewerKit.createFileWorkbench = () => ({});
    const appJs = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    const startup = appJs.indexOf('  /* ---------------- Event Bindings & Keyboard Shortcuts');
    assert.ok(startup > 0);
    // Expose the session entry point without starting unrelated SPA bindings and polling.
    vm.runInContext(`${appJs.slice(0, startup)}\n global.openSession = openSession;\n})(window);`, ctx);
    await ctx.openSession('t3', 't1');

    const timestamps = [...elements.get('messages').innerHTML.matchAll(/<span class="msg-ts" title="([^"]*)">([^<]*)<\/span>/g)]
      .map(([, title, text]) => ({ title, text }));
    const { fmtBrowserTime, fmtBrowserTimeTitle } = ctx.ArchiveViewerTime;
    assert.deepEqual(timestamps, [
      { title: `${fmtBrowserTimeTitle(message.createdAt)} ~ ${fmtBrowserTimeTitle(message.updatedAt)}`, text: fmtBrowserTime(message.updatedAt, { seconds: true }) },
      { title: fmtBrowserTimeTitle(message.createdAt), text: fmtBrowserTime(message.createdAt, { seconds: true }) },
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-12.2: Markdown summary probe parses long YAML frontmatter (> 2048 bytes)', () => {
  const tmp = makeTempDir('aav-bug12-fm-');
  try {
    const longTags = Array.from({ length: 120 }, (_, i) => `  - tag-number-${String(i).padStart(3, '0')}-extra-padding`).join('\n');
    const mdContent = [
      '---',
      'tags:',
      longTags,
      'title: Long Frontmatter Title',
      'project: LongFmProject',
      'created_at: 2026-11-20',
      'updated_at: 2026-11-25',
      '---',
      '',
      '## user',
      'Hello long frontmatter',
      '',
    ].join('\n');
    assert.ok(Buffer.byteLength(mdContent, 'utf8') > 3500);
    fs.writeFileSync(path.join(tmp, 'long-fm.md'), mdContent, 'utf8');

    const md = createMarkdownAdapter({ dirs: [tmp] });
    const items = md.listSessions().items;
    assert.equal(items.length, 1);
    assert.equal(items[0].title, 'Long Frontmatter Title');
    assert.equal(items[0].group, 'LongFmProject');
    assert.equal(items[0].updatedAt, '2026-11-25');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-12.2: a partial delimiter at byte 2048 does not end Markdown frontmatter', () => {
  const tmp = makeTempDir('aav-bug12-boundary-');
  try {
    const before = '---\nignored: ';
    const probe = `${before}${'x'.repeat(2048 - Buffer.byteLength(before) - 4)}\n---`;
    assert.equal(Buffer.byteLength(probe), 2048);
    fs.writeFileSync(path.join(tmp, 'boundary.md'), `${probe}: value\ntitle: After Boundary\nproject: Boundary Project\ncreated_at: 2026-11-20\nupdated_at: 2026-11-25\n---\n## user\nHello\n`);
    const [item] = createMarkdownAdapter({ dirs: [tmp] }).listSessions().items;
    assert.equal(item.title, 'After Boundary');
    assert.equal(item.group, 'Boundary Project');
    assert.equal(item.updatedAt, '2026-11-25');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-12.3: ViewerKit FALLBACK_I18N includes loading and vkCloseFindTitle (no hardcoded Close find)', () => {
  const fvJs = fs.readFileSync(path.resolve('public/file-viewer.js'), 'utf8');
  const i18nJs = fs.readFileSync(path.resolve('public/i18n.js'), 'utf8');

  // Extract FALLBACK_I18N block
  const fbMatch = fvJs.match(/const FALLBACK_I18N = \{([\s\S]*?)\};/);
  assert.ok(fbMatch, 'FALLBACK_I18N must exist in public/file-viewer.js');
  assert.match(fbMatch[1], /\bloading:\s*'/, 'FALLBACK_I18N must include loading');
  assert.match(fbMatch[1], /\bvkCloseFindTitle:\s*'/, 'FALLBACK_I18N must include vkCloseFindTitle');
  assert.doesNotMatch(fvJs, /aria-label="Close find"/, 'Hardcoded aria-label="Close find" must use vt("vkCloseFindTitle")');
  assert.match(i18nJs, /\bvkCloseFindTitle:/, 'public/i18n.js must define vkCloseFindTitle');
});

test('BUG-12.3: AppI18n localizes the File Viewer close-find button', () => {
  const { AppI18n, ViewerKit } = loadBrowserScripts();
  const container = {
    dataset: {},
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  for (const [lang, label] of [['en', 'Close find'], ['zh', '关闭查找']]) {
    AppI18n.setLang(lang);
    ViewerKit.renderFileDocument({ container, fileData: { path: '/fixture.txt', content: 'Example' } });
    const button = container.innerHTML.match(/<button\b[^>]*\bid="vkFindClose"[^>]*>/)?.[0];
    assert.ok(button);
    assert.ok(button.includes(` title="${label}"`), button);
    assert.ok(button.includes(` aria-label="${label}"`), button);
  }
});

test('BUG-13: File browser roots deduplicate, prefer explicit workspaceRoots, skip missing dirs, and label ephemeral worktrees', async () => {
  const tmp = makeTempDir('aav-bug13-');
  try {
    const discoveredParent = path.join(tmp, 'projects');
    const realMain = path.join(discoveredParent, 'agent-archive-viewer');
    const configuredNested = path.join(realMain, 'nested');
    const missingDir = path.join(tmp, 'deleted-workspace');
    const wtDir = path.join(tmp, '.t3', 'worktrees', 'agent-archive-viewer', 't3-abc123');
    fs.mkdirSync(configuredNested, { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });

    // 1. buildAllowedRoots unit check
    const roots = buildAllowedRoots([
      { path: realMain, label: 'Explicit Main', kind: 'configured' },
      { path: realMain, label: 'Discovered Main', kind: 't3' },
      { path: discoveredParent, label: 'Discovered Parent', kind: 't3' },
      configuredNested,
      { path: missingDir, label: 'Missing', kind: 't3' },
      { path: wtDir, label: 't3-abc123', kind: 't3' },
    ]);
    assert.deepEqual(roots.map(r => r.path), [realMain, configuredNested, wtDir].map(resolveCanonicalPath));
    assert.equal(roots[0].label, 'Explicit Main', 'Explicit configured root must win');
    assert.equal(roots[0].kind, 'configured');
    assert.match(roots[2].label, /worktree/i, 'Ephemeral worktree must be labeled as worktree');

    // 2. HTTP /api/fs/roots check with T3 discovered roots + explicit workspaceRoots
    const dbPath = path.join(tmp, 'statev2.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE projection_projects (
        project_id TEXT PRIMARY KEY,
        title TEXT,
        workspace_root TEXT,
        deleted_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT,
        title TEXT,
        default_provider TEXT,
        created_at TEXT,
        updated_at TEXT,
        deleted_at TEXT,
        archived_at TEXT,
        payload_json TEXT
      );
    `);
    db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p1', 'Main', realMain);
    db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p2', 'Missing', missingDir);
    db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p3', 'WT', wtDir);
    db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p4', 'Parent', discoveredParent);
    db.close();

    const cfgPath = path.join(tmp, 'config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        host: '127.0.0.1',
        port: 0,
        disableAutoDiscovery: true,
        workspaceRoots: [{ path: realMain, label: 'Configured Primary' }, configuredNested],
        sources: { t3: { dbPath } },
      }),
      'utf8',
    );
    const ctx = createArchiveViewerServer({ eagerConnect: false, configPath: cfgPath });
    await new Promise(r => ctx.server.listen(0, '127.0.0.1', r));
    try {
      const port = ctx.server.address().port;
      const res = await fetch(`http://127.0.0.1:${port}/api/fs/roots`).then(r => r.json());
      assert.equal(res.ok, true);
      assert.deepEqual(res.roots.map(r => r.path).sort(), [realMain, configuredNested, wtDir].map(resolveCanonicalPath).sort());
      const mainEntry = res.roots.find(r => r.path === resolveCanonicalPath(realMain));
      assert.ok(mainEntry);
      assert.equal(mainEntry.label, 'Configured Primary', 'Explicit workspaceRoots must take precedence over T3 discovered root');
      assert.equal(res.roots.some(r => r.path.includes('deleted-workspace')), false);
    } finally {
      await new Promise(r => ctx.server.close(r));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
