// SPDX-License-Identifier: GPL-3.0-only
// cs-window: anchored windows found by their anchor URL, tabs put into them, nothing outside
// them closed. A fake browser stands in for Chrome: windows, browser contexts, the window the
// user used last (where Chrome puts a new tab) and the tab-numbering extension.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  tabNumber, validAnchorId, anchorUrl, parseAnchor, nextAnchorId, anchors, findWindow,
  openWindow, windowTabs, openTab, closeTabs, closeWindow, takeLock,
} from '../lib/cs-window.mjs';
import { sessionInfo, shortSession } from '../lib/cs-session.mjs';

const DEFAULT = 'ctx-default';
const S1 = { id: 'db71c497-2b86-4112-af14-a5568c3c633a', pid: 403758, name: 'rekrutacje-96', cwd: '/home/u/proj' };
const S2 = { id: '11112222-aaaa-bbbb-cccc-ddddeeeeffff', pid: 5, name: 'other', cwd: '/home/u/other' };

function fakeBrowser({ extension = true, userWindow = 1, navError = null } = {}) {
  let nextWin = 100;
  let nextN = 500;
  let seq = 0;
  let ctx = 0;
  const log = [];
  let lastActive = userWindow;
  const targets = [{ target_id: 'user-1', type: 'page', url: 'https://example.com/user', title: '[5] the user', context_id: DEFAULT, window: userWindow }];
  const add = (url, window, context_id = DEFAULT) => {
    const n = ++nextN;
    const t = { target_id: `t${++seq}`, type: 'page', url, title: url.startsWith('about:') ? url : `[${n}] ${url}`, context_id, window, n };
    targets.push(t);
    return t;
  };
  const d = {
    log, all: targets,
    async targets() { return targets.map(({ window, n, ...t }) => ({ ...t })); },
    async windowOf(id) {
      const t = targets.find((x) => x.target_id === id);
      if (!t) throw new Error('no target');
      return t.window;
    },
    async create({ url, newWindow, focus, browserContextId }) {
      const context_id = browserContextId ?? DEFAULT;
      let window;
      if (newWindow) window = nextWin++;
      else if (browserContextId) window = targets.find((t) => t.context_id === context_id)?.window ?? nextWin++;
      else window = lastActive;
      if (newWindow && focus !== false) lastActive = window;
      const t = add(url, window, context_id);
      log.push(`create${newWindow ? ' new-window' : ''}${focus === false ? ' no-focus' : ''}${browserContextId ? ` in ${browserContextId}` : ''} -> w${window}`);
      return t.target_id;
    },
    async close(id) {
      const i = targets.findIndex((t) => t.target_id === id);
      if (i < 0) throw new Error('no target');
      log.push(`close ${targets[i].url}`);
      targets.splice(i, 1);
    },
    async activate(id) { lastActive = targets.find((t) => t.target_id === id).window; log.push('activate'); },
    async createContext() { return `ctx-${++ctx}`; },
    async navigate(id, url) {
      if (navError) return { errorText: navError };
      const t = targets.find((x) => x.target_id === id);
      t.url = url;
      t.title = `[${t.n}] ${url}`;
      return {};
    },
    extCreate: extension ? async (windowId, url) => {
      const t = add(url, windowId);
      log.push(`ext-create -> w${windowId}`);
      return { n: t.n };
    } : undefined,
    async tabNumberOf(id) { return tabNumber(targets.find((t) => t.target_id === id)?.title); },
    async sleep() {},
    async lock() { return async () => {}; },
  };
  return d;
}

test('tabNumber, validAnchorId, shortSession', () => {
  assert.equal(tabNumber('[12] Example'), 12);
  assert.equal(tabNumber('Example [12]'), null);
  assert.equal(tabNumber('[12]'), 12, 'a page without a title of its own');
  assert.equal(tabNumber('[12] '), 12);
  assert.equal(tabNumber('[12]x'), null);
  assert.ok(validAnchorId('db71c497-1'));
  assert.ok(!validAnchorId('a b'));
  assert.ok(!validAnchorId('x'));
  assert.equal(shortSession(S1.id), 'db71c497');
  assert.equal(shortSession(null), null);
});

test('the anchor URL carries the session and is read back from a target', () => {
  const url = anchorUrl({ id: 'db71c497-1', mode: 'shared', role: 'main', session: S1, opened: 'T' }, 'file:///p/assets/');
  const a = parseAnchor({ type: 'page', url, title: '[7] chrome-shared window', target_id: 'x', context_id: 'c' });
  assert.deepEqual({ ...a }, { id: 'db71c497-1', mode: 'shared', role: 'main', session: S1.id, pid: S1.pid, name: S1.name,
    cwd: S1.cwd, opened: 'T', target_id: 'x', context_id: 'c', tab: 7 });
  // Another plugin version (another path) still counts; another file does not.
  assert.ok(parseAnchor({ type: 'page', url: url.replace('/p/', '/q/1.9.0/') }));
  assert.equal(parseAnchor({ type: 'page', url: url.replace('chrome-shared-anchor', 'crek-anchor') }), null);
  assert.equal(parseAnchor({ type: 'page', url: 'https://evil.example/chrome-shared-anchor.html?anchor=db71c497-1' }), null);
});

test('nextAnchorId takes the first free number', () => {
  assert.equal(nextAnchorId('abc12345', []), 'abc12345-1');
  assert.equal(nextAnchorId('abc12345', [{ id: 'abc12345-1' }, { id: 'abc12345-3' }]), 'abc12345-2');
});

test('open: one main window per session, in the background, reused; --new gives another anchor', async () => {
  const d = fakeBrowser();
  const a = await openWindow(d, S1, { mode: 'shared', short: 'db71c497' });
  assert.equal(a.created, true);
  assert.equal(a.anchor.id, 'db71c497-1');
  assert.equal(a.anchor.role, 'main');
  assert.match(d.log[0], /new-window no-focus -> w100/);
  const again = await openWindow(d, S1, { mode: 'shared', short: 'db71c497' });
  assert.equal(again.created, false);
  assert.equal(again.anchor.id, 'db71c497-1');
  const other = await openWindow(d, S2, { mode: 'shared', short: '11112222' });
  assert.equal(other.anchor.id, '11112222-1');
  assert.notEqual(other.window_id, a.window_id);
  const iso = await openWindow(d, S1, { mode: 'isolated', extra: true, short: 'db71c497' });
  assert.equal(iso.anchor.id, 'db71c497-2');
  assert.equal(iso.anchor.mode, 'isolated');
  assert.equal(iso.anchor.context_id, 'ctx-1');
  assert.equal((await anchors(d)).length, 3);
});

test('open asked for another mode than the open main window: reuses it and says so', async () => {
  const d = fakeBrowser();
  await openWindow(d, S1, { mode: 'shared', short: 'db71c497' });
  const w = await openWindow(d, S1, { mode: 'isolated', short: 'db71c497' });
  assert.equal(w.created, false);
  assert.match(w.warnings.join(), /already open in shared mode/);
});

test('shared mode: a tab goes into the anchored window through the extension, never into the user window', async () => {
  const d = fakeBrowser();
  const w = await openWindow(d, S1, { mode: 'shared', short: 'db71c497' });
  const t = await openTab(d, w, 'https://example.org/');
  assert.equal(t.route, 'extension');
  assert.equal(await d.windowOf(t.target_id), w.window_id);
  assert.ok(t.tab > 0);
  const tabs = await windowTabs(d, w);
  assert.equal(tabs.length, 2);
  assert.equal(tabs[0].anchor, true);
  assert.equal(tabs[1].url, 'https://example.org/');
  assert.ok(!tabs.some((x) => x.target_id === 'user-1'));
});

test('shared mode without the extension: the window is brought forward only when Chrome puts the tab elsewhere', async () => {
  const d = fakeBrowser({ extension: false });
  const w = await openWindow(d, S1, { mode: 'shared', short: 'db71c497' });
  const t = await openTab(d, w, 'https://example.org/');
  assert.equal(t.route, 'activate');
  assert.equal(await d.windowOf(t.target_id), w.window_id);
  assert.ok(d.log.some((l) => l.startsWith('close about:blank#')), 'the misplaced tab is closed');
  assert.ok(d.log.includes('activate'));
  const t2 = await openTab(d, w, 'https://example.net/');
  assert.equal(t2.route, 'background');
});

test('isolated mode: tabs join the window through its context', async () => {
  const d = fakeBrowser();
  const w = await openWindow(d, S1, { mode: 'isolated', short: 'db71c497' });
  const t = await openTab(d, w, 'https://example.org/');
  assert.equal(t.route, 'context');
  assert.equal(await d.windowOf(t.target_id), w.window_id);
  assert.equal((await windowTabs(d, w)).length, 2);
});

test('a navigation error closes the new tab again and reports the error', async () => {
  const d = fakeBrowser({ navError: 'net::ERR_NAME_NOT_RESOLVED' });
  const w = await openWindow(d, S1, { mode: 'shared', short: 'db71c497' });
  const before = d.all.length;
  const t = await openTab(d, w, 'https://nonexistent.invalid/');
  assert.equal(t.error, 'net::ERR_NAME_NOT_RESOLVED');
  assert.equal(t.closed, true);
  assert.equal(d.all.length, before);
});

test('close-tab closes only tabs of the window, never the anchor or a tab elsewhere', async () => {
  const d = fakeBrowser();
  const w1 = await openWindow(d, S1, { mode: 'shared', short: 'db71c497' });
  const w2 = await openWindow(d, S2, { mode: 'shared', short: '11112222' });
  const mine = await openTab(d, w1, 'https://example.org/');
  const theirs = await openTab(d, w2, 'https://example.net/');
  const r = await closeTabs(d, w1, { tabs: [mine.tab, theirs.tab, 5, w1.anchor.tab] });
  assert.deepEqual(r.closed.map((c) => c.key), [`[${mine.tab}]`]);
  assert.equal(r.refused.length, 3);
  assert.match(r.refused.find((x) => x.key === `[${w1.anchor.tab}]`).reason, /anchor/);
  assert.ok(d.all.some((t) => t.target_id === theirs.target_id));
  assert.ok(d.all.some((t) => t.target_id === 'user-1'));
});

test('close: every tab of the window, the anchor last; with --keep the anchor stays', async () => {
  const d = fakeBrowser();
  const w = await openWindow(d, S1, { mode: 'shared', short: 'db71c497' });
  const a = await openTab(d, w, 'https://example.org/');
  const b = await openTab(d, w, 'https://example.net/');
  const kept = await closeWindow(d, w, { keep: [b.tab, 9999] });
  assert.deepEqual(kept.closed.map((c) => c.tab), [a.tab]);
  assert.deepEqual(kept.kept.map((c) => c.tab), [b.tab]);
  assert.deepEqual(kept.missing, [9999]);
  assert.equal(kept.anchor_closed, false);
  assert.ok(await findWindow(d, w.anchor.id));
  const all = await closeWindow(d, w);
  assert.equal(all.anchor_closed, true);
  assert.equal(d.log.at(-1).startsWith('close file:'), true, 'the anchor is closed last');
  assert.equal(await findWindow(d, w.anchor.id), null);
  assert.deepEqual(d.all.map((t) => t.target_id), ['user-1']);
});

test('sessionInfo reads the name and directory from the session state file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-sess-'));
  try {
    const env = { CLAUDE_CODE_SESSION_ID: S1.id, CLAUDE_PID: '42' };
    assert.deepEqual(sessionInfo({ env, cwd: '/x', dir }), { id: S1.id, pid: 42, name: null, name_source: null, cwd: '/x' });
    writeFileSync(join(dir, '42.json'), JSON.stringify({ sessionId: S1.id, name: 'Kontekst', nameSource: 'user', cwd: '/proj' }));
    assert.deepEqual(sessionInfo({ env, cwd: '/x', dir }), { id: S1.id, pid: 42, name: 'Kontekst', name_source: 'user', cwd: '/proj' });
    assert.equal(sessionInfo({ env: {}, cwd: '/x', dir }).id, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('takeLock: a second taker waits; a stale lock is taken over', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-lock-'));
  try {
    const release = await takeLock('w', { dir });
    await assert.rejects(takeLock('w', { dir, waitMs: 200 }), /holds/);
    await release();
    const r2 = await takeLock('w', { dir });
    const r3 = await takeLock('w', { dir, staleMs: 0, waitMs: 500 });
    await r3(); await r2();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
