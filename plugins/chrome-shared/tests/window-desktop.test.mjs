// SPDX-License-Identifier: GPL-3.0-only
// cs-window-desktop (EXPERIMENTAL): where it is supported, reading the desktops, choosing one from
// the config, moving a window with fakes (no X11, no browser), and the hook's cost while it is off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  windowDesktopSupport, desktopTool, parseRootDesktops, resolveDesktop, desktopLabel, describeDesktops,
  parseWindowDesktop, moveCommand, applyWindowDesktop, ALL_DESKTOPS, relativeToLast,
} from '../lib/cs-window-desktop.mjs';
import { DEFAULTS } from '../lib/cs-config.mjs';

const X11 = { DISPLAY: ':1', XDG_SESSION_TYPE: 'x11', XDG_CURRENT_DESKTOP: 'KDE', PATH: '/usr/bin' };
const has = (...tools) => (c) => tools.includes(c);
const DESK = (over = {}) => ({ ...DEFAULTS.experimental.window_desktop, enabled: true, desktop: 15, ...over });

// `xprop -root` on the KDE Plasma 5.27 / X11 machine the module was tested on (16 desktops).
const KDE_ROOT = [
  '_NET_SUPPORTED(ATOM) = _NET_SUPPORTED, _NET_SUPPORTING_WM_CHECK, _NET_CLIENT_LIST, _NET_NUMBER_OF_DESKTOPS, _NET_CURRENT_DESKTOP, _NET_DESKTOP_NAMES, _NET_ACTIVE_WINDOW, _NET_WM_DESKTOP, _NET_WM_STATE',
  '_NET_NUMBER_OF_DESKTOPS(CARDINAL) = 16',
  '_NET_DESKTOP_NAMES(UTF8_STRING) = "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "Pulpit 15", "Pulpit 16"',
  '_NET_CURRENT_DESKTOP(CARDINAL) = 13',
].join('\n');
// GNOME (X11): dynamic workspaces, no names set.
const GNOME_ROOT = [
  '_NET_SUPPORTED(ATOM) = _NET_WM_NAME, _NET_CLOSE_WINDOW, _NET_WM_STATE, _NET_WM_DESKTOP, _NET_NUMBER_OF_DESKTOPS, _NET_CURRENT_DESKTOP',
  '_NET_NUMBER_OF_DESKTOPS(CARDINAL) = 3',
  '_NET_DESKTOP_NAMES:  not found.',
  '_NET_CURRENT_DESKTOP(CARDINAL) = 0',
].join('\n');
// Xwayland under Sway / Hyprland (wlroots): no EWMH desktops.
const WLROOTS_ROOT = [
  '_NET_SUPPORTED(ATOM) = _NET_WM_STATE, _NET_ACTIVE_WINDOW, _NET_WM_MOVERESIZE, _NET_CLIENT_LIST, _NET_CLIENT_LIST_STACKING',
  '_NET_NUMBER_OF_DESKTOPS:  not found.',
  '_NET_DESKTOP_NAMES:  not found.',
  '_NET_CURRENT_DESKTOP:  not found.',
].join('\n');

test('support: Windows, macOS and other systems say why; Linux needs DISPLAY, xprop and xdotool or wmctrl', () => {
  const s = (o) => windowDesktopSupport({ env: X11, has: has('xprop', 'xdotool', 'wmctrl'), platform: 'linux', ...o });
  assert.match(s({ platform: 'win32' }).reason, /^Windows: a program may move only its own windows/);
  assert.match(s({ platform: 'darwin' }).reason, /^macOS: .*Space/);
  assert.match(s({ platform: 'freebsd' }).reason, /freebsd: not supported/);
  assert.match(s({ env: { ...X11, DISPLAY: '' } }).reason, /DISPLAY is not set/);
  assert.match(s({ has: has('xdotool') }).reason, /xprop is missing/);
  assert.match(s({ has: has('xprop') }).reason, /xdotool or wmctrl is needed/);
  assert.deepEqual(s({}), { supported: true, reason: null, tool: 'xdotool' });
  assert.equal(s({ has: has('xprop', 'wmctrl') }).tool, 'wmctrl');
  // A Wayland session with Xwayland (DISPLAY set) is not refused here: the window manager decides (readDesktops).
  assert.equal(s({ env: { ...X11, XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' } }).supported, true);
  assert.equal(desktopTool(has()), null);
});

test('parseRootDesktops: KDE (names), GNOME (no names), wlroots Xwayland (no EWMH desktops)', () => {
  const kde = parseRootDesktops(KDE_ROOT);
  assert.deepEqual([kde.ewmh, kde.count, kde.current, kde.names.length, kde.names[14]], [true, 16, 13, 16, 'Pulpit 15']);
  assert.deepEqual(parseRootDesktops(GNOME_ROOT), { ewmh: true, count: 3, names: [], current: 0 });
  assert.equal(parseRootDesktops(WLROOTS_ROOT).ewmh, false);
  assert.deepEqual(parseRootDesktops('_NET_DESKTOP_NAMES(UTF8_STRING) = "A \\"x\\"", "B, C"').names, ['A "x"', 'B, C']);
  assert.equal(parseRootDesktops('').ewmh, false);
});

test('resolveDesktop: a number counts from 1, a name ignores case; the property index counts from 0', () => {
  const kde = parseRootDesktops(KDE_ROOT);
  assert.deepEqual(resolveDesktop(15, kde), { index: 14, label: '15 ("Pulpit 15")', warning: null });
  assert.deepEqual(resolveDesktop(1, kde), { index: 0, label: '1', warning: null }); // name "1" = the number: not repeated
  assert.deepEqual(resolveDesktop('pulpit 16', kde).index, 15);
  assert.deepEqual(resolveDesktop(' Pulpit 15 ', kde).index, 14);
  assert.equal(resolveDesktop('14', kde).index, 13); // a string is a name: the 14th desktop is named "14" here
  // No desktop is named "15" (it is "Pulpit 15"): digits only count as a number.
  assert.deepEqual(resolveDesktop('15', kde), { index: 14, label: '15 ("Pulpit 15")', warning: null });
  assert.equal(resolveDesktop('17', kde).index, null);
  // A name wins over a number: a desktop named "2" in the 5th place.
  assert.equal(resolveDesktop('2', { count: 5, names: ['a', 'b', 'c', 'd', '2'] }).index, 4);
  const notNamed = resolveDesktop('Mail', kde);
  assert.equal(notNamed.index, null);
  assert.match(notNamed.warning, /no desktop is named "Mail" — the window is left where it opens \(if_missing: "stay"\); desktops: 1 "1", .* 15 "Pulpit 15", 16 "Pulpit 16"/);
});

test('resolveDesktop: a desktop that is not there — stay (default) or last; never created', () => {
  const gnome = parseRootDesktops(GNOME_ROOT);
  const stay = resolveDesktop(5, gnome);
  assert.equal(stay.index, null);
  assert.match(stay.warning, /desktop 5 does not exist \(there are 3\) — the window is left where it opens/);
  const last = resolveDesktop(5, gnome, 'last');
  assert.equal(last.index, 2);
  assert.match(last.warning, /the last one, 3, is used instead \(if_missing: "last"\)/);
  assert.equal(resolveDesktop('Mail', gnome, 'last').index, 2);
  assert.match(resolveDesktop(null, gnome).warning, /desktop is not set/);
  assert.match(resolveDesktop(2, { count: 1, names: [] }).warning, /there is 1\)/);
});

test('"last" and "last-N": counted back from the number of desktops at that moment', () => {
  assert.deepEqual(['last', 'LAST', ' last-1 ', 'last - 2', 'last-0', 'last-', 'lastx', 'Last-1x', 15, null].map(relativeToLast),
    [0, 0, 1, 2, 0, null, null, null, null, null]);
  const kde = parseRootDesktops(KDE_ROOT); // 16 desktops
  assert.deepEqual(resolveDesktop('last', kde), { index: 15, label: '16 ("Pulpit 16")', warning: null });
  assert.deepEqual(resolveDesktop('last-1', kde), { index: 14, label: '15 ("Pulpit 15")', warning: null });
  assert.equal(resolveDesktop('last-15', kde).index, 0);
  // GNOME with dynamic workspaces: 3 = two in use and the empty one GNOME keeps at the end.
  const gnome = parseRootDesktops(GNOME_ROOT);
  assert.equal(resolveDesktop('last', gnome).index, 2); // the empty one: the window gets a workspace of its own
  assert.equal(resolveDesktop('last-1', gnome).index, 1); // the last one in use
  assert.equal(resolveDesktop('last', { ...gnome, count: 5 }).index, 4); // one more workspace later: "last" follows
  // N too large: as if_missing says.
  const stay = resolveDesktop('last-3', gnome);
  assert.equal(stay.index, null);
  assert.match(stay.warning, /"last-3" points before the first desktop \(there are 3\) — the window is left where it opens \(if_missing: "stay"\)/);
  const last = resolveDesktop('last-3', gnome, 'last');
  assert.equal(last.index, 2);
  assert.match(last.warning, /the last one, 3, is used instead/);
  // The keyword wins over a desktop that happens to be named "last".
  assert.equal(resolveDesktop('last', { count: 3, names: ['last', 'b', 'c'] }).index, 2);
});

test('apply: "last-1" moves the window to the desktop before the last one', async () => {
  const st = fakeX();
  const r = await run(st, { desk: DESK({ desktop: 'last-1' }) });
  assert.deepEqual([r.applied, r.index, r.desktop], [true, 14, '15 ("Pulpit 15")']);
  assert.ok(st.calls.includes('xdotool set_desktop_for_window 0x10 14'));
});

test('labels and lists of desktops', () => {
  assert.equal(desktopLabel(14, ['a']), '15');
  assert.equal(desktopLabel(1, ['Dom', 'Praca']), '2 ("Praca")');
  assert.equal(describeDesktops({ count: 3, names: ['A'] }), '1 "A", 2, 3');
  assert.match(describeDesktops({ count: 30, names: [] }, 4), /^1, 2, 3, 4, … \(30 in all\)$/);
});

test('one window: its desktop, and the command that moves it', () => {
  assert.equal(parseWindowDesktop('_NET_WM_DESKTOP(CARDINAL) = 14'), 14);
  assert.equal(parseWindowDesktop('_NET_WM_DESKTOP(CARDINAL) = 4294967295'), ALL_DESKTOPS);
  assert.equal(parseWindowDesktop('_NET_WM_DESKTOP:  not found.'), null);
  assert.deepEqual(moveCommand('xdotool', '0xf600011', 14), ['xdotool', ['set_desktop_for_window', '0xf600011', '14']]);
  assert.deepEqual(moveCommand('wmctrl', '0xf600011', 14), ['wmctrl', ['-i', '-r', '0xf600011', '-t', '14']]);
  assert.throws(() => moveCommand('kdotool', '0x1', 1), /unknown tool/);
});

/** A fake X11: root properties, two Chrome windows of pid 123 and one of another browser, a window manager that may ignore requests. */
function fakeX({ root = KDE_ROOT, honour = true, start = 13, names = { '0x10': '[3] Gry - Google Chrome', '0x20': '[7] Poczta - Google Chrome', '0x30': '[3] Gry - Google Chrome' } } = {}) {
  const st = { calls: [], desk: { '0x10': start, '0x20': start, '0x30': start } };
  st.exec = (cmd, args) => {
    st.calls.push([cmd, ...args].join(' '));
    if (cmd === 'xprop' && args[0] === '-root' && args[1] === '_NET_CLIENT_LIST') return '_NET_CLIENT_LIST(WINDOW): window id # 0x10, 0x20, 0x30';
    if (cmd === 'xprop' && args[0] === '-root') return root;
    if (cmd === 'xprop' && args[2] === '_NET_WM_DESKTOP') return `_NET_WM_DESKTOP(CARDINAL) = ${st.desk[args[1]]}`;
    if (cmd === 'xprop' && args[0] === '-id') {
      const pid = args[1] === '0x30' ? 999 : 123;
      return `_NET_WM_PID(CARDINAL) = ${pid}\nWM_CLASS(STRING) = "google-chrome", "Google-chrome"\n_NET_WM_NAME(UTF8_STRING) = "${names[args[1]]}"`;
    }
    if (cmd === 'xdotool' || cmd === 'wmctrl') {
      if (honour) st.desk[cmd === 'xdotool' ? args[1] : args[2]] = Number(args.at(-1));
      return '';
    }
    throw new Error(`unexpected ${cmd}`);
  };
  return st;
}
const D = { browserPid: async () => 123 };
const run = (st, over = {}) => applyWindowDesktop({ d: D, desk: DESK(), tabs: async () => [{ tab: 3, title: '[3] Gry' }], env: X11, platform: 'linux',
  has: has('xprop', 'xdotool'), exec: st.exec, sleep: async () => {}, ...over });

test('apply: finds the window of the browser\'s process by [N], moves it with xdotool, checks it moved', async () => {
  const st = fakeX();
  const r = await run(st);
  assert.deepEqual([r.applied, r.desktop, r.index, r.from, r.xid, r.already, r.warnings], [true, '15 ("Pulpit 15")', 14, 13, '0x10', false, []]);
  assert.ok(st.calls.includes('xdotool set_desktop_for_window 0x10 14'));
  assert.equal(st.desk['0x30'], 13); // the same [3] title in another browser's window: untouched
  assert.equal(st.desk['0x20'], 13);
});

test('apply: wmctrl when there is no xdotool; nothing sent when the window is there already', async () => {
  const st = fakeX();
  assert.equal((await run(st, { has: has('xprop', 'wmctrl') })).applied, true);
  assert.ok(st.calls.includes('wmctrl -i -r 0x10 -t 14'));
  const there = fakeX({ start: 14 });
  const r = await run(there);
  assert.deepEqual([r.applied, r.already], [true, true]);
  assert.ok(!there.calls.some((c) => c.startsWith('xdotool')));
});

test('apply: a window manager that ignores the request is reported, not taken for a success', async () => {
  const st = fakeX({ honour: false });
  const r = await run(st, { checkTries: 3 });
  assert.equal(r.applied, false);
  assert.match(r.warnings.join(), /did not move the window to desktop 15 \("Pulpit 15"\) \(it is on 14\)/);
});

test('apply: unsupported system — one warning, no X11 call at all', async () => {
  for (const platform of ['win32', 'darwin']) {
    const st = fakeX();
    const r = await run(st, { platform });
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /^experimental.window_desktop is on, but not supported here — .*; nothing done$/);
    assert.deepEqual(st.calls, []);
  }
});

test('apply: no EWMH desktops (Sway / Hyprland Xwayland) — one warning, the window not searched for', async () => {
  const st = fakeX({ root: WLROOTS_ROOT });
  const r = await run(st, { env: { ...X11, XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-1' } });
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /offers no virtual desktops to X11 windows .*Sway or Hyprland/);
  assert.deepEqual(st.calls, ['xprop -root _NET_SUPPORTED _NET_NUMBER_OF_DESKTOPS _NET_DESKTOP_NAMES _NET_CURRENT_DESKTOP']);
});

test('apply: a missing desktop — stays (no move) or goes to the last one', async () => {
  const st = fakeX();
  const stay = await run(st, { desk: DESK({ desktop: 17 }) });
  assert.equal(stay.applied, false);
  assert.match(stay.warnings.join(), /desktop 17 does not exist \(there are 16\)/);
  assert.ok(!st.calls.some((c) => c.startsWith('xdotool')));
  const last = await run(fakeX(), { desk: DESK({ desktop: 'Mail', if_missing: 'last' }) });
  assert.deepEqual([last.applied, last.index, last.desktop], [true, 15, '16 ("Pulpit 16")']);
});

test('apply: the window is not found (no tab of it in any X11 window title) — a warning, nothing moved', async () => {
  const st = fakeX();
  const r = await run(st, { tabs: async () => [{ tab: 42, title: '[42] x' }], findTries: 2 });
  assert.equal(r.applied, false);
  assert.match(r.warnings.join(), /no X11 window shows a tab of this window \(yet\) — the window was not moved/);
  assert.ok(!st.calls.some((c) => c.startsWith('xdotool')));
});

// The hook must cost nothing while both modules are off: it may read the config, never the browser.
const HOOK = fileURLToPath(new URL('../hooks/session-window', import.meta.url));
async function hookRun(cfg, extraEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cs-desk-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  for (const tool of ['xprop', 'xdotool']) { writeFileSync(join(bin, tool), '#!/bin/sh\nexit 0\n'); chmodSync(join(bin, tool), 0o755); }
  const server = createServer((s) => { server.hits++; s.destroy(); });
  server.hits = 0;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const user = join(root, 'user.json');
    writeFileSync(user, JSON.stringify(cfg));
    const env = { ...process.env, XDG_CURRENT_DESKTOP: 'XFCE', XDG_SESSION_TYPE: 'x11', DISPLAY: ':0', WAYLAND_DISPLAY: '', PATH: `${bin}${delimiter}${process.env.PATH}`,
      ...extraEnv, CS_USER_CONFIG: user, CS_CHROME_PORT: String(server.address().port), CS_PROXY_PORT: '1', CLAUDE_PROJECT_DIR: root,
      XDG_CACHE_HOME: join(root, 'cache'), XDG_DATA_HOME: join(root, 'data') };
    const child = spawn(process.execPath, [HOOK], { env, cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end(JSON.stringify({ cwd: root, session_id: 's', tool_name: 'mcp__plugin_chrome-shared_browser__new_page', tool_input: { url: 'https://example.com/' } }));
    let out = '';
    child.stdout.on('data', (b) => { out += b; });
    const code = await new Promise((r) => child.on('exit', r));
    return { code, out, hits: server.hits };
  } finally { server.close(); rmSync(root, { recursive: true, force: true }); }
}
const cfg = (desk) => ({ version: 1, chrome_shared_version: '1.9.0', window: { mode: 'off' }, experimental: { window_desktop: desk } });

test('hook: desktop module off, or on without a desktop, or on an unsupported system — never touches the browser', async () => {
  for (const [c, env] of [[cfg({ enabled: false, desktop: 15 }), {}], [cfg({ enabled: true }), {}], [cfg({ enabled: true, desktop: 15 }), { DISPLAY: '' }],
    [cfg({ enabled: 'yes', desktop: 15 }), {}]]) {
    const r = await hookRun(c, env);
    assert.deepEqual([r.code, r.out, r.hits], [0, '', 0], JSON.stringify([c, env]));
  }
});

test('hook: desktop module on, on an X11 desktop with the tools — asks the browser (and stays silent when it is not Chrome)', async () => {
  const r = await hookRun(cfg({ enabled: true, desktop: 15 }));
  assert.deepEqual([r.code, r.out], [0, '']);
  assert.ok(r.hits >= 1);
});
