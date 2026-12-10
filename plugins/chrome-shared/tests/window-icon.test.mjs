// SPDX-License-Identifier: GPL-3.0-only
// cs-window-icon (EXPERIMENTAL): the text on the icon, where it is supported, the .desktop entry,
// finding the X11 window, sweeping leftovers, and applying it with fakes (no X11, no browser).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  nameWords, linesFromSessionName, linesFromDirectory, iconLines, windowIconSupport, desktopEntry, fileBase,
  leftovers, sweepWindowIcons, removeWindowIcon, parseClientList, parseWindowProps, pickXWindow, findLogo,
  renderExpression, applyWindowIcon, stampOf,
} from '../lib/cs-window-icon.mjs';
import { DEFAULTS } from '../lib/cs-config.mjs';

const ICON = (over = {}) => ({ ...JSON.parse(JSON.stringify(DEFAULTS.experimental.window_icon)), enabled: true, ...over });
const KDE = { DISPLAY: ':1', XDG_SESSION_TYPE: 'x11', XDG_CURRENT_DESKTOP: 'KDE', PATH: '/usr/bin' };
const all = () => true;

test('session name: words are runs with a letter or digit, punctuation at their ends dropped', () => {
  assert.deepEqual(nameWords('CREK - Rekrutacje automatyczne v2'), ['CREK', 'Rekrutacje', 'automatyczne', 'v2']);
  assert.deepEqual(nameWords('  „Gry 3D”, modele! '), ['Gry', '3D', 'modele']);
  assert.deepEqual(nameWords('— · –'), []);
  assert.deepEqual(nameWords(null), []);
});

test('session name: the user\'s example and the defaults', () => {
  const name = 'CREK - Rekrutacje automatyczne v2';
  assert.deepEqual(linesFromSessionName(name, { words: 1, max_chars: 6 }), ['CREK']);
  assert.deepEqual(linesFromSessionName(name, DEFAULTS.experimental.window_icon.session_name), ['CREK']); // 1 word, 5 chars
  assert.deepEqual(linesFromSessionName('Mostownia testy', { words: 1, max_chars: 5 }), ['Mosto']);
  assert.deepEqual(linesFromSessionName(name, { words: 2, max_chars: 12 }), ['CREK', 'Rekruta']); // "CREK Rekruta" = 12
  assert.deepEqual(linesFromSessionName(name, { words: 3, max_chars: 30 }), ['CREK', 'Rekrutacje', 'automatyczne']);
  assert.deepEqual(linesFromSessionName(name, { words: 2, max_chars: 5 }), ['CREK']); // the cut falls on the space
  assert.deepEqual(linesFromSessionName('Zażółć gęślą', { words: 1, max_chars: 4 }), ['Zażó']); // characters, not bytes
  assert.deepEqual(linesFromSessionName('', { words: 1, max_chars: 5 }), []);
});

test('directory: its own name, cut', () => {
  assert.deepEqual(linesFromDirectory('/home/u/Claude/Rekrutacje', { max_chars: 10 }), ['Rekrutacje']);
  assert.deepEqual(linesFromDirectory('/home/u/kotwica-chrome/', { max_chars: 7 }), ['kotwica']);
  assert.deepEqual(linesFromDirectory('/', { max_chars: 10 }), []);
});

test('iconLines: the three sources, the fallback to the directory, and no text', () => {
  const s = { name: 'CREK - Rekrutacje automatyczne v2', cwd: '/home/u/Rekrutacje' };
  assert.deepEqual(iconLines(ICON(), s), { lines: ['CREK'], source: 'session_name', warnings: [] });
  assert.deepEqual(iconLines(ICON({ source: 'directory' }), s).lines, ['Rekrutacje']);
  assert.deepEqual(iconLines(ICON({ source: 'text', text: [' CREK ', 'v2'] }), s).lines, ['CREK', 'v2']);
  const unnamed = iconLines(ICON(), { name: null, cwd: '/home/u/Mostownia' });
  assert.deepEqual(unnamed.lines, ['Mostownia']);
  assert.equal(unnamed.source, 'directory');
  assert.match(unnamed.warnings.join(), /no name/);
  const none = iconLines(ICON({ source: 'text', text: null }), s);
  assert.deepEqual(none.lines, []);
  assert.match(none.warnings.join(), /text is not set/);
});

test('support: KDE on X11 only; everything else says why', () => {
  assert.deepEqual(windowIconSupport({ platform: 'linux', env: KDE, has: all }), { supported: true, reason: null, sycoca: 'kbuildsycoca6' });
  assert.equal(windowIconSupport({ platform: 'linux', env: KDE, has: (c) => c !== 'kbuildsycoca6' }).sycoca, 'kbuildsycoca5');
  assert.equal(windowIconSupport({ platform: 'linux', env: { ...KDE, XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }, has: all }).supported, false);
  assert.match(windowIconSupport({ platform: 'linux', env: { ...KDE, XDG_CURRENT_DESKTOP: 'XFCE' }, has: all }).reason, /only KDE Plasma/);
  assert.match(windowIconSupport({ platform: 'linux', env: { ...KDE, XDG_SESSION_TYPE: 'wayland' }, has: all }).reason, /Wayland/);
  assert.match(windowIconSupport({ platform: 'linux', env: { ...KDE, WAYLAND_DISPLAY: 'wayland-0' }, has: all }).reason, /Wayland/);
  assert.match(windowIconSupport({ platform: 'linux', env: { ...KDE, DISPLAY: undefined }, has: all }).reason, /DISPLAY/);
  assert.match(windowIconSupport({ platform: 'linux', env: KDE, has: (c) => c !== 'xprop' }).reason, /xprop/);
  assert.match(windowIconSupport({ platform: 'linux', env: KDE, has: (c) => !c.startsWith('kbuildsycoca') }).reason, /kbuildsycoca/);
  assert.match(windowIconSupport({ platform: 'win32', env: {}, has: all }).reason, /Windows/);
  assert.match(windowIconSupport({ platform: 'darwin', env: {}, has: all }).reason, /macOS/);
});

test('the .desktop entry: hidden, the icon, one line per field', () => {
  const e = desktopEntry({ anchorId: 'abcd1234-1', port: 9226, lines: ['CREK'], icon: '/c/x.png', session: { name: 'a\nb', cwd: '/p' }, stamp: stampOf(['CREK'], null) });
  assert.match(e, /^\[Desktop Entry\]\nType=Application\n/);
  assert.match(e, /\nName=CREK \(chrome-shared\)\n/);
  assert.match(e, /\nIcon=\/c\/x\.png\n/);
  assert.match(e, /\nNoDisplay=true\n/);
  assert.match(e, /\nComment=chrome-shared window abcd1234-1 — session a b, \/p\n/);
  assert.equal(fileBase(9226, 'abcd1234-1'), 'chrome-shared-window-9226-abcd1234-1');
});

test('xprop output: client list and one window', () => {
  assert.deepEqual(parseClientList('_NET_CLIENT_LIST(WINDOW): window id # 0x1e00004, 0xf400003'), ['0x1e00004', '0xf400003']);
  assert.deepEqual(parseClientList('_NET_CLIENT_LIST:  not found.'), []);
  const w = parseWindowProps('_NET_WM_PID(CARDINAL) = 1033253\nWM_CLASS(STRING) = "google-chrome (/p)", "Google-chrome"\n_NET_WM_NAME(UTF8_STRING) = "[12] Oferta \\"X\\" - Google Chrome"\n');
  assert.deepEqual(w, { pid: 1033253, wmClass: ['google-chrome (/p)', 'Google-chrome'], name: '[12] Oferta "X" - Google Chrome' });
});

test('pickXWindow: by [N] of any tab of the window, by title without [N], only the browser\'s windows', () => {
  const cls = ['google-chrome', 'Google-chrome'];
  const xw = [
    { id: '0x1', pid: 10, wmClass: cls, name: '[1] chrome-shared window abcd-1 — x - Google Chrome' },
    { id: '0x2', pid: 10, wmClass: cls, name: '[12] Oferty - Google Chrome' },
    { id: '0x3', pid: 99, wmClass: cls, name: '[3] obcy Chrome - Google Chrome' },
    { id: '0x4', pid: 10, wmClass: ['konsole', 'konsole'], name: '[5] nie Chrome' },
    { id: '0x5', pid: 10, wmClass: cls, name: 'Nowa karta - Google Chrome' },
  ];
  assert.deepEqual(pickXWindow(xw, { pid: 10, tabs: [{ tab: 1, title: '' }, { tab: 7, title: '' }] }), { xid: '0x1', reason: null });
  assert.equal(pickXWindow(xw, { pid: 10, tabs: [{ tab: 12, title: '' }] }).xid, '0x2');
  assert.equal(pickXWindow(xw, { pid: 10, tabs: [{ tab: 2, title: '' }] }).xid, null); // [2] is not [12]
  assert.equal(pickXWindow(xw, { pid: 10, tabs: [{ tab: 3, title: '' }] }).xid, null); // another browser
  assert.equal(pickXWindow(xw, { pid: 10, tabs: [{ tab: 5, title: '' }] }).xid, null); // not a Chrome window
  assert.equal(pickXWindow(xw, { pid: 10, tabs: [{ tab: null, title: 'Nowa karta' }] }).xid, '0x5');
  assert.match(pickXWindow(xw, { pid: 10, tabs: [{ tab: 1, title: '' }, { tab: 12, title: '' }] }).reason, /2 X11 windows/);
  assert.equal(pickXWindow(xw, { pid: null, tabs: [{ tab: 3, title: '' }] }).xid, '0x3');
});

function dirs() {
  const root = mkdtempSync(join(tmpdir(), 'cs-icon-'));
  const env = { ...KDE, CS_WINDOW_ICON_DIR: join(root, 'icons'), CS_APPLICATIONS_DIR: join(root, 'apps') };
  mkdirSync(env.CS_WINDOW_ICON_DIR); mkdirSync(env.CS_APPLICATIONS_DIR);
  return { root, env, done: () => rmSync(root, { recursive: true, force: true }) };
}

test('leftovers: only this port, only anchors not open, only files old enough', () => {
  const now = 1_000_000;
  const f = (name, age) => ({ dir: '/d', name, mtimeMs: now - age });
  const files = [
    f('chrome-shared-window-9226-aaaa-1.desktop', 600_000), f('chrome-shared-window-9226-aaaa-1.png', 600_000),
    f('chrome-shared-window-9226-bbbb-1.desktop', 600_000),
    f('chrome-shared-window-9226-cccc-1.desktop', 1_000), // just made
    f('chrome-shared-window-9321-aaaa-1.desktop', 600_000), // another browser
    f('google-chrome.desktop', 600_000),
  ];
  assert.deepEqual(leftovers(files, { port: 9226, openIds: new Set(['bbbb-1']), now }).map((x) => x.name),
    ['chrome-shared-window-9226-aaaa-1.desktop', 'chrome-shared-window-9226-aaaa-1.png']);
  assert.deepEqual(leftovers(files, { port: 9226, openIds: null, now }).map((x) => x.name),
    ['chrome-shared-window-9226-aaaa-1.desktop', 'chrome-shared-window-9226-aaaa-1.png', 'chrome-shared-window-9226-bbbb-1.desktop']);
});

test('sweep and remove on disk', () => {
  const t = dirs();
  try {
    const old = Date.now() / 1000 - 3600;
    for (const [dir, name] of [[t.env.CS_APPLICATIONS_DIR, 'chrome-shared-window-9300-gone-1.desktop'], [t.env.CS_WINDOW_ICON_DIR, 'chrome-shared-window-9300-gone-1.png'],
      [t.env.CS_APPLICATIONS_DIR, 'chrome-shared-window-9300-open-1.desktop'], [t.env.CS_APPLICATIONS_DIR, 'other.desktop']]) {
      writeFileSync(join(dir, name), 'x'); utimesSync(join(dir, name), old, old);
    }
    const removed = sweepWindowIcons({ port: 9300, openIds: new Set(['open-1']), env: t.env });
    assert.equal(removed.length, 2);
    assert.ok(existsSync(join(t.env.CS_APPLICATIONS_DIR, 'chrome-shared-window-9300-open-1.desktop')));
    assert.ok(existsSync(join(t.env.CS_APPLICATIONS_DIR, 'other.desktop')));
    assert.equal(removeWindowIcon({ port: 9300, anchorId: 'open-1', env: t.env }).length, 1);
    assert.equal(removeWindowIcon({ port: 9300, anchorId: 'open-1', env: t.env }).length, 0);
  } finally { t.done(); }
});

test('findLogo: CS_WINDOW_ICON_LOGO first, only real PNG files, null without any', () => {
  const t = dirs();
  try {
    const png = join(t.root, 'logo.png');
    writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]));
    writeFileSync(join(t.root, 'fake.png'), 'not a png at all');
    assert.equal(findLogo({ env: { CS_WINDOW_ICON_LOGO: png }, candidates: [] }).path, png);
    assert.equal(findLogo({ env: {}, candidates: [join(t.root, 'fake.png'), png] }).path, png);
    assert.equal(findLogo({ env: {}, candidates: [join(t.root, 'none.png')] }), null);
    assert.equal(findLogo({ env: { CS_WINDOW_ICON_LOGO: 'none' }, candidates: [png] }), null);
  } finally { t.done(); }
});

test('renderExpression embeds the lines and the logo as data, nothing else', () => {
  const e = renderExpression({ logo: null, lines: ['a"b', '</script>'] });
  assert.match(e, /lines = \["a\\"b","<\/script>"\]/);
  assert.match(e, /logo = null/);
  assert.doesNotThrow(() => new Function(`return ${e}`)); // valid JavaScript
});

function fakes({ xwins, png = Buffer.from('PNG').toString('base64') }) {
  const calls = [];
  const exec = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'xprop' && args[0] === '-root') return `_NET_CLIENT_LIST(WINDOW): window id # ${xwins.map((w) => w.id).join(', ')}`;
    if (cmd === 'xprop' && args[0] === '-id' && args[2] === '_NET_WM_PID') {
      const w = xwins.find((x) => x.id === args[1]);
      return `_NET_WM_PID(CARDINAL) = ${w.pid}\nWM_CLASS(STRING) = "google-chrome", "Google-chrome"\n_NET_WM_NAME(UTF8_STRING) = "${w.name}"\n`;
    }
    return '';
  };
  const d = { evaluated: 0, async evaluateIn() { this.evaluated++; return { png, size: 72, stroke: 8 }; }, async browserPid() { return 10; } };
  return { calls, exec, d };
}

test('applyWindowIcon: draws once, writes both files, tells KDE, marks the right window', async () => {
  const t = dirs();
  try {
    const logo = join(t.root, 'logo.png');
    writeFileSync(logo, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]));
    const env = { ...t.env, CS_WINDOW_ICON_LOGO: logo };
    const f = fakes({ xwins: [{ id: '0x7', pid: 10, name: '[4] chrome-shared window abcd-1 — s - Google Chrome' }, { id: '0x8', pid: 10, name: '[9] other - Google Chrome' }] });
    const win = { anchor: { id: 'abcd-1', target_id: 'T1' } };
    const args = { d: f.d, port: 9300, win, session: { name: 'CREK - Rekrutacje automatyczne v2', cwd: '/p' }, icon: ICON({ session_name: { words: 1, max_chars: 6 } }),
      tabsOf: async () => [{ tab: 4, title: 'x' }], env, platform: 'linux', has: all, exec: f.exec, sleep: async () => {} };
    const r = await applyWindowIcon(args);
    assert.equal(r.applied, true, r.warnings.join());
    assert.deepEqual(r.lines, ['CREK']);
    assert.equal(r.xid, '0x7');
    const base = 'chrome-shared-window-9300-abcd-1';
    assert.equal(readFileSync(join(t.env.CS_WINDOW_ICON_DIR, `${base}.png`), 'utf8'), 'PNG');
    assert.match(readFileSync(join(t.env.CS_APPLICATIONS_DIR, `${base}.desktop`), 'utf8'), /Name=CREK \(chrome-shared\)/);
    assert.ok(f.calls.some((c) => c[0].startsWith('kbuildsycoca')));
    assert.deepEqual(f.calls.at(-1), ['xprop', '-id', '0x7', '-f', '_KDE_NET_WM_DESKTOP_FILE', '8u', '-set', '_KDE_NET_WM_DESKTOP_FILE', base]);
    assert.equal(r.logo, logo);
    assert.match(readFileSync(join(t.env.CS_APPLICATIONS_DIR, `${base}.desktop`), 'utf8'), /X-Chrome-Shared-Stamp=.*logo\.png/);
    // The same text again: not drawn again, the window marked again.
    const again = await applyWindowIcon(args);
    assert.equal(again.applied, true);
    assert.equal(f.d.evaluated, 1);
  } finally { t.done(); }
});

test('applyWindowIcon: unsupported desktop, no window found — warnings, nothing breaks', async () => {
  const t = dirs();
  try {
    const f = fakes({ xwins: [{ id: '0x8', pid: 10, name: '[9] other - Google Chrome' }] });
    const base = { d: f.d, port: 9300, win: { anchor: { id: 'abcd-1', target_id: 'T1' } }, session: { name: 'CREK', cwd: '/p' }, icon: ICON(),
      tabsOf: async () => [{ tab: 4, title: 'x' }], has: all, exec: f.exec, sleep: async () => {}, findTries: 2 };
    const gnome = await applyWindowIcon({ ...base, env: { ...t.env, XDG_CURRENT_DESKTOP: 'GNOME' }, platform: 'linux' });
    assert.equal(gnome.applied, false);
    assert.match(gnome.warnings.join(), /not supported here — desktop GNOME/);
    assert.equal(f.calls.length, 0);
    const mac = await applyWindowIcon({ ...base, env: t.env, platform: 'darwin' });
    assert.match(mac.warnings.join(), /macOS/);
    const lost = await applyWindowIcon({ ...base, env: t.env, platform: 'linux' });
    assert.equal(lost.applied, false);
    assert.match(lost.warnings.join(), /no X11 window shows a tab/);
  } finally { t.done(); }
});
