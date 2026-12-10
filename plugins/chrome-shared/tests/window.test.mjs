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
  validOwner, validRole, programAnchorId, crekScanName, describeAnchor,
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
    async isolatedContexts() { return [...new Set(targets.map((t) => t.context_id).filter((c) => c !== DEFAULT))]; },
    /** A tab another program opened itself, in a new window (and context). */
    addForeign(url, context_id = DEFAULT) { return add(url, nextWin++, context_id); },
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
  assert.deepEqual({ ...a }, { id: 'db71c497-1', mode: 'shared', owner: 'session', role: 'main', session: S1.id, pid: S1.pid, name: S1.name,
    cwd: S1.cwd, opened: 'T', wname: null, scope: null, legacy: null, foreign: false, name_source: null, target_id: 'x', context_id: 'c', tab: 7 });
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

// ---------------------------------------------------------------- program windows (1.9.0)

const CREK = { owner: 'crek', role: 'work', scope: 'browser' };

test('owner, role, ids: helpers', () => {
  assert.ok(validOwner('crek'));
  assert.ok(!validOwner('session'));
  assert.ok(!validOwner('Crek'));
  assert.ok(!validOwner('c'));
  assert.ok(validRole('scan'));
  assert.ok(!validRole('Scan'));
  assert.equal(programAnchorId({ owner: 'crek', role: 'work', scope: 'browser' }), 'crek-work');
  assert.equal(programAnchorId({ owner: 'crek', role: 'scan', name: '20261210-2130', scope: 'browser' }), 'crek-scan-20261210-2130');
  assert.equal(programAnchorId({ owner: 'tool', role: 'run', scope: 'session', short: 'db71c497' }), 'tool-run-sdb71c497');
  assert.equal(crekScanName('crek-scan-20261210-2130'), '20261210-2130');
  assert.equal(crekScanName('my-scan'), 'my-scan');
  assert.ok(validAnchorId(`crek-scan-${'x'.repeat(80)}`));
});

test('a program\'s window: found again by owner, role, name and scope — by every session when the scope is browser', async () => {
  const d = fakeBrowser();
  const w = await openWindow(d, S1, { mode: 'shared', short: 'db71c497', ...CREK });
  assert.equal(w.created, true);
  assert.equal(w.anchor.id, 'crek-work');
  assert.deepEqual([w.anchor.owner, w.anchor.role, w.anchor.scope, w.anchor.session], ['crek', 'work', 'browser', S1.id]);
  assert.match(d.log[0], /new-window no-focus/);
  // Another session orders the same window: the same one.
  const again = await openWindow(d, S2, { mode: 'shared', short: '11112222', ...CREK });
  assert.equal(again.created, false);
  assert.equal(again.window_id, w.window_id);
  // The session's own window is another window; its main window is not the program's.
  const own = await openWindow(d, S1, { mode: 'shared', short: 'db71c497' });
  assert.equal(own.anchor.id, 'db71c497-1');
  assert.notEqual(own.window_id, w.window_id);
  // A scan: isolated, named.
  const scan = await openWindow(d, S1, { mode: 'isolated', short: 'db71c497', owner: 'crek', role: 'scan', name: '20261210-2130', scope: 'browser' });
  assert.equal(scan.anchor.id, 'crek-scan-20261210-2130');
  assert.equal(scan.anchor.mode, 'isolated');
  assert.equal(scan.anchor.context_id, 'ctx-1');
  // Scope session: one per session.
  const t1 = await openWindow(d, S1, { mode: 'shared', short: 'db71c497', owner: 'tool', role: 'run' });
  const t2 = await openWindow(d, S2, { mode: 'shared', short: '11112222', owner: 'tool', role: 'run' });
  assert.deepEqual([t1.anchor.id, t2.anchor.id], ['tool-run-sdb71c497', 'tool-run-s11112222']);
  assert.equal((await anchors(d)).length, 5);
  assert.match(describeAnchor(scan.anchor), /window of crek, role scan, name 20261210-2130, scope browser/);
});

test('a program\'s window in another mode than asked is used as it is, with a warning', async () => {
  const d = fakeBrowser();
  await openWindow(d, S1, { mode: 'shared', short: 'db71c497', ...CREK });
  const w = await openWindow(d, S1, { mode: 'isolated', short: 'db71c497', ...CREK });
  assert.equal(w.created, false);
  assert.match(w.warnings.join(), /already open in shared mode/);
});

test('legacy CREK anchors count as CREK\'s windows: reused, never opened again', async () => {
  const d = fakeBrowser();
  const work = d.addForeign('file:///home/u/.claude/plugins/cache/x/crek/1.13.2/assets/crek-work-anchor.html');
  const scan = d.addForeign('file:///home/u/.claude/plugins/cache/x/crek/1.13.2/assets/crek-anchor.html?scan=crek-scan-20261209-0100', 'ctx-old');
  const a = await anchors(d);
  assert.deepEqual(a.map((x) => [x.id, x.owner, x.role, x.mode, x.legacy]), [
    ['crek-work', 'crek', 'work', 'shared', 'crek'], ['crek-scan-20261209-0100', 'crek', 'scan', 'isolated', 'crek']]);
  const w = await openWindow(d, S1, { mode: 'shared', short: 'db71c497', ...CREK });
  assert.equal(w.created, false);
  assert.equal(w.anchor.target_id, work.target_id);
  assert.match(w.warnings.join(), /opened by an older crek/);
  const s = await openWindow(d, S1, { mode: 'isolated', short: 'db71c497', owner: 'crek', role: 'scan', name: '20261209-0100', scope: 'browser' });
  assert.equal(s.anchor.target_id, scan.target_id);
  const t = await openTab(d, s, 'https://board.example/');
  assert.equal(t.route, 'context');
  assert.equal(d.all.find((x) => x.target_id === t.target_id).context_id, 'ctx-old');
  assert.equal(parseAnchor({ type: 'page', url: 'file:///x/crek-anchor.html' }), null, 'a scan anchor without its name is not one');
});

test('foreign anchors from the config: found, listed with their owner, tabs go in; the mode comes from the context', async () => {
  const d = fakeBrowser();
  const foreign = [{ owner: 'myapp', url_contains: 'myapp-anchor.html', id_param: 'win' }, { owner: 'tool', url_contains: '/tool/anchor' }];
  const fa = d.addForeign('file:///opt/myapp/myapp-anchor.html?win=abc');
  d.addForeign('https://localhost:8080/tool/anchor?x=1', 'ctx-tool');
  d.addForeign('file:///opt/myapp/myapp-anchor.html?win=bad%20id');
  assert.equal((await anchors(d)).length, 0, 'not without the declaration');
  const list = await anchors(d, { foreign });
  assert.deepEqual(list.map((x) => [x.id, x.owner, x.role, x.mode, x.foreign]), [
    ['myapp-abc', 'myapp', 'foreign', 'shared', true], ['tool', 'tool', 'foreign', 'isolated', true]]);
  const w = await findWindow(d, 'myapp-abc', { foreign });
  assert.equal(w.anchor.target_id, fa.target_id);
  const t = await openTab(d, w, 'https://example.org/');
  assert.equal(await d.windowOf(t.target_id), w.window_id);
  assert.match(describeAnchor(w.anchor), /foreign window of myapp \(declared in the config\)/);
  // A program's order never takes a foreign window, even of the same owner.
  const own = await openWindow(d, S1, { mode: 'shared', short: 'db71c497', owner: 'myapp', role: 'run', scope: 'browser', foreign });
  assert.equal(own.created, true);
  assert.notEqual(own.anchor.target_id, fa.target_id);
});

test('a program id held by a foreign window is refused, not shared', async () => {
  const d = fakeBrowser();
  const foreign = [{ owner: 'crek', url_contains: 'their-anchor.html' }];
  d.addForeign('file:///opt/their-anchor.html');
  // Their id is `crek`; ours would be `crek-work`: no clash.
  const w = await openWindow(d, S1, { mode: 'shared', short: 'db71c497', ...CREK, foreign });
  assert.equal(w.anchor.id, 'crek-work');
  const foreign2 = [{ owner: 'crek', url_contains: 'their-anchor.html', id_param: 'w' }];
  d.addForeign('file:///opt/their-anchor.html?w=scan-x');
  await assert.rejects(openWindow(d, S1, { mode: 'shared', short: 'db71c497', owner: 'crek', role: 'scan', name: 'x', scope: 'browser', foreign: foreign2 }), /crek-scan-x is taken/);
});

test('close --if-empty: only an empty window goes; otherwise nothing is closed and what is left is named', async () => {
  const d = fakeBrowser();
  const w = await openWindow(d, S1, { mode: 'shared', short: 'db71c497', ...CREK });
  const t = await openTab(d, w, 'https://example.org/');
  const r = await closeWindow(d, w, { ifEmpty: true });
  assert.equal(r.anchor_closed, false);
  assert.deepEqual(r.left.map((x) => x.tab), [t.tab]);
  assert.ok(d.all.some((x) => x.target_id === t.target_id));
  await closeTabs(d, w, { tabs: [t.tab] });
  const r2 = await closeWindow(d, w, { ifEmpty: true });
  assert.equal(r2.anchor_closed, true);
  assert.equal(await findWindow(d, 'crek-work'), null);
});

test('tabs on about:blank (a script\'s own) and on a local file', async () => {
  const d = fakeBrowser();
  const w = await openWindow(d, S1, { mode: 'shared', short: 'db71c497', ...CREK });
  const blank = await openTab(d, w, 'about:blank');
  assert.equal(blank.error, null);
  assert.equal(blank.tab, null, 'about:blank gets no [N] — nothing to wait for');
  assert.equal(d.all.find((x) => x.target_id === blank.target_id).url, 'about:blank');
  const file = await openTab(d, w, 'file:///home/u/cv.pdf');
  assert.equal(await d.windowOf(file.target_id), w.window_id);
  assert.ok(file.tab > 0);
});

test('the anchor URL of a program window carries owner, role, name and scope; a session window\'s none of them', () => {
  const url = anchorUrl({ id: 'crek-scan-x1', mode: 'isolated', role: 'scan', owner: 'crek', name: 'x1', scope: 'browser', session: S1, opened: 'T' }, 'file:///p/assets/');
  const q = new URL(url).searchParams;
  assert.deepEqual([q.get('owner'), q.get('role'), q.get('wname'), q.get('scope')], ['crek', 'scan', 'x1', 'browser']);
  const a = parseAnchor({ type: 'page', url, title: '[3] x', target_id: 't' });
  assert.deepEqual([a.owner, a.role, a.wname, a.scope, a.mode, a.name], ['crek', 'scan', 'x1', 'browser', 'isolated', S1.name]);
  const sessionUrl = new URL(anchorUrl({ id: 'db71c497-1', mode: 'shared', role: 'main', session: S1 }, 'file:///p/assets/')).searchParams;
  assert.equal(sessionUrl.get('owner'), null);
  assert.equal(parseAnchor({ type: 'page', url: url.replace('owner=crek', 'owner=session') }), null);
  assert.equal(parseAnchor({ type: 'page', url: url.replace('role=scan', 'role=SCAN') }), null);
});

// ---------------------------------------------------------------- 1.10.0

test('the anchor carries the session name\'s source (a derived name is no name for the icon)', () => {
  const url = anchorUrl({ id: 'db71c497-1', mode: 'shared', role: 'main', session: { ...S1, name_source: 'derived' } }, 'file:///p/assets/');
  assert.equal(parseAnchor({ type: 'page', url, target_id: 'x' }).name_source, 'derived');
  assert.equal(new URL(anchorUrl({ id: 'db71c497-1', mode: 'shared', role: 'main', session: { ...S1, name: null, name_source: 'derived' } }, 'file:///p/assets/')).searchParams.get('name_source'), null);
});

test('--front: a program\'s window for the user opens focused; every other window behind', async () => {
  const d = fakeBrowser();
  const w = await openWindow(d, S1, { mode: 'shared', short: 'db71c497', owner: 'crek', role: 'batch', name: 'b1', scope: 'browser', front: true });
  assert.equal(w.created, true);
  assert.match(d.log[0], /new-window -> w100/);
  assert.doesNotMatch(d.log[0], /no-focus/);
  await openWindow(d, S1, { mode: 'shared', short: 'db71c497', owner: 'crek', role: 'work', scope: 'browser' });
  assert.match(d.log.at(-1), /no-focus/);
});
