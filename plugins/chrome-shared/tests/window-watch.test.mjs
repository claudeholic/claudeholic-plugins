// SPDX-License-Identifier: GPL-3.0-only
// cs-window-watch (1.10.0): every new window of the browser gets the configured desktop, and a window
// with an anchor its icon — whoever opened it. Windows open when the watch starts are never moved.
// Fakes stand in for the browser, the config and the two modules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createWindowWatch, planWindow, settingsFor } from '../lib/cs-window-watch.mjs';
import { anchorUrl } from '../lib/cs-window.mjs';
import { iconSettingsFor, sessionFromAnchor } from '../lib/cs-window-icon.mjs';
import { defaultSettings } from '../lib/cs-config.mjs';

const S1 = { id: 'db71c497-2b86-4112-af14-a5568c3c633a', pid: 4, name: 'Rekrutacje CREK', name_source: 'user', cwd: '/home/u/proj' };

function settings({ desk = false, icon = false } = {}) {
  const s = defaultSettings();
  s.experimental.window_desktop.enabled = desk;
  s.experimental.window_desktop.desktop = 'last';
  s.experimental.window_icon.enabled = icon;
  return s;
}

/** A browser: pages {target_id, url, title, window}. */
function harness({ pages = [], user = settings(), project = null } = {}) {
  const all = [...pages];
  const calls = { desktop: [], icon: [], settings: [] };
  const timers = [];
  const d = {
    async targets() { return all.map(({ window, ...t }) => ({ type: 'page', ...t })); },
    async windowOf(id) { const t = all.find((x) => x.target_id === id); if (!t) throw new Error('gone'); return t.window; },
    async release() {},
  };
  const w = createWindowWatch({
    port: 1,
    windowOf: (id) => d.windowOf(id),
    connectDriver: async () => d,
    settings: (anchor) => { calls.settings.push(anchor?.cwd ?? null); return anchor?.cwd && project ? project : user; },
    applyDesktop: async ({ desk, tabs }) => { calls.desktop.push({ desktop: desk.desktop, tabs: await tabs() }); return { applied: true, desktop: desk.desktop, warnings: [] }; },
    applyIcon: async ({ key, session, icon }) => { calls.icon.push({ key, session, icon }); return { applied: true, lines: icon.text ?? [], warnings: [] }; },
    supported: () => ({ desk: true, icon: true }),
    timer: (fn) => timers.push(fn),
  });
  const add = (t) => { all.push(t); w.onTarget({ type: 'page', targetId: t.target_id }); };
  const run = async () => { while (timers.length) { timers.shift()(); await w.idle(); } };
  return { w, add, run, calls, all };
}

const anchorPage = (id, window, extra = {}) => ({ target_id: `a-${id}`, window, title: `[9] chrome-shared window ${id}`,
  url: anchorUrl({ id, mode: 'shared', role: extra.role ?? 'main', session: S1, owner: extra.owner ?? 'session', name: extra.name ?? null, scope: extra.scope ?? null }, 'file:///p/assets/') });

test('windows open at the start are never moved; a new one is — once, whatever number of tabs it gets', async () => {
  const h = harness({ pages: [{ target_id: 'u1', window: 1, title: '[1] the user', url: 'https://a.example/' }], user: settings({ desk: true }) });
  h.w.prime([1]);
  h.add({ target_id: 'u2', window: 1, title: '[2] another tab', url: 'https://b.example/' });
  await h.run();
  assert.equal(h.calls.desktop.length, 0, 'a tab in a window that was open: nothing');
  h.add({ target_id: 'n1', window: 7, title: 'Nowa karta', url: 'chrome://newtab/' }); // the user's Ctrl+N
  h.add({ target_id: 'n2', window: 7, title: '[3] x', url: 'https://c.example/' });
  await h.run();
  assert.equal(h.calls.desktop.length, 1);
  assert.equal(h.calls.desktop[0].desktop, 'last');
  assert.equal(h.calls.icon.length, 0, 'no anchor: Chrome\'s own icon');
});

test('a window with an anchor: desktop now, icon later — a program\'s window shows the program\'s name', async () => {
  const h = harness({ user: settings({ desk: true, icon: true }) });
  h.add(anchorPage('crek-batch-b1', 5, { owner: 'crek', role: 'batch', name: 'b1', scope: 'browser' }));
  await h.run();
  assert.equal(h.calls.desktop.length, 1);
  assert.equal(h.calls.icon.length, 1);
  assert.equal(h.calls.icon[0].key, 'crek-batch-b1');
  assert.deepEqual(h.calls.icon[0].icon.text, ['CREK']);
  assert.equal(h.calls.icon[0].icon.source, 'text');
  h.add(anchorPage('db71c497-1', 6));
  await h.run();
  const own = h.calls.icon.at(-1);
  assert.equal(own.icon.source, 'session_name', 'a session\'s window: the settings as they are');
  assert.equal(own.session.name, 'Rekrutacje CREK');
});

test('the settings: the user file, and for an anchored window the project of its directory', async () => {
  const h = harness({ user: settings(), project: settings({ desk: true }) });
  h.add({ target_id: 'p1', window: 3, title: '[4] x', url: 'https://x.example/' });
  await h.run();
  assert.equal(h.calls.desktop.length, 0, 'both off in the user file, no anchor: nothing');
  h.add(anchorPage('db71c497-1', 4));
  await h.run();
  assert.equal(h.calls.desktop.length, 1, 'the project file of the anchor\'s directory turns the desktop on');
  assert.ok(h.calls.settings.includes('/home/u/proj'));
});

test('a target without a window (hidden, closed meanwhile) is skipped', async () => {
  const h = harness({ user: settings({ desk: true }) });
  h.w.onTarget({ type: 'page', targetId: 'gone' });
  h.w.onTarget({ type: 'service_worker', targetId: 'sw' });
  await h.run();
  assert.equal(h.calls.desktop.length, 0);
});

test('planWindow and the icon helpers', () => {
  assert.deepEqual(planWindow(null, null), { desktop: false, icon: false });
  assert.deepEqual(planWindow(settings({ desk: true, icon: true }), null), { desktop: true, icon: false });
  assert.deepEqual(planWindow(settings({ desk: true, icon: true }), { id: 'x' }, { deskSupported: false }), { desktop: false, icon: true });
  const s = settings({ desk: true });
  s.experimental.window_desktop.desktop = null;
  assert.equal(planWindow(s, null).desktop, false, 'no desktop set: nothing to move to');
  const icon = settings().experimental.window_icon;
  assert.equal(iconSettingsFor(null, icon), icon);
  assert.equal(iconSettingsFor({ owner: 'session' }, icon), icon);
  assert.deepEqual(iconSettingsFor({ owner: 'averylongprogramname' }, icon).text, ['AVERYLONGP']);
  assert.deepEqual(sessionFromAnchor({ session: 's', pid: 1, name: 'n', name_source: 'derived', cwd: '/c' }), { id: 's', pid: 1, name: 'n', name_source: 'derived', cwd: '/c' });
});

test('settingsFor reads the user file and the project file above the anchor\'s directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-watch-'));
  try {
    const home = join(root, 'home');
    const proj = join(home, 'proj');
    mkdirSync(join(proj, 'sub'), { recursive: true });
    const env = { CS_USER_CONFIG: join(home, 'user.json') };
    writeFileSync(env.CS_USER_CONFIG, JSON.stringify({ version: 1, chrome_shared_version: '1.10.0', experimental: { window_desktop: { enabled: true, desktop: 'last' } } }));
    assert.equal(settingsFor(null, { env, home }).experimental.window_desktop.desktop, 'last');
    writeFileSync(join(proj, 'chrome-shared.config.json'), JSON.stringify({ version: 1, chrome_shared_version: '1.10.0', experimental: { window_desktop: { desktop: 2 } } }));
    assert.equal(settingsFor({ cwd: join(proj, 'sub') }, { env, home }).experimental.window_desktop.desktop, 2);
    writeFileSync(env.CS_USER_CONFIG, '{ broken');
    assert.equal(settingsFor(null, { env, home }), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
