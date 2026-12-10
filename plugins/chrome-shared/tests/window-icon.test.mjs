// SPDX-License-Identifier: GPL-3.0-only
// cs-window-icon (EXPERIMENTAL): the text on the icon, where it is supported, the .desktop entry,
// finding the X11 window, sweeping leftovers, and applying it with fakes (no X11, no browser).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, readdirSync, existsSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  nameWords, linesFromSessionName, linesFromDirectory, iconLines, windowIconSupport, desktopEntry, fileBase,
  leftovers, sweepWindowIcons, removeWindowIcon, parseClientList, parseWindowProps, pickXWindow, findLogo,
  renderExpression, applyWindowIcon, stampOf, pickNewPage, openKeys, windowKey,
} from '../lib/cs-window-icon.mjs';
import { tabNumber, parseAnchor } from '../lib/cs-window.mjs';
import { spawnSync, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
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
    f('chrome-shared-window-9226-w77.xid', 600_000),
    f('chrome-shared-window-9226-w77.0a1b2c3d.png', 600_000),
    f('chrome-shared-window-9226-cccc-1.desktop', 1_000), // just made
    f('chrome-shared-window-9321-aaaa-1.desktop', 600_000), // another browser
    f('google-chrome.desktop', 600_000),
  ];
  assert.deepEqual(leftovers(files, { port: 9226, openIds: new Set(['bbbb-1', 'w77']), now }).map((x) => x.name),
    ['chrome-shared-window-9226-aaaa-1.desktop', 'chrome-shared-window-9226-aaaa-1.png']);
  assert.deepEqual(leftovers(files, { port: 9226, openIds: new Set(['bbbb-1']), now }).map((x) => x.name),
    ['chrome-shared-window-9226-aaaa-1.desktop', 'chrome-shared-window-9226-aaaa-1.png', 'chrome-shared-window-9226-w77.xid', 'chrome-shared-window-9226-w77.0a1b2c3d.png']);
  assert.equal(leftovers(files, { port: 9226, openIds: null, now }).length, 5);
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
    writeFileSync(join(t.env.CS_WINDOW_ICON_DIR, 'chrome-shared-window-9300-open-1.0a1b2c3d.png'), 'x');
    assert.equal(removeWindowIcon({ port: 9300, anchorId: 'open-1', env: t.env }).length, 2);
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
  const d = { evaluated: 0, async drawHidden() { this.evaluated++; return { png, sizes: [72], strokes: [8] }; }, async browserPid() { return 10; } };
  return { calls, exec, d };
}

test('applyWindowIcon: draws once, writes both files, tells KDE, marks the right window', async () => {
  const t = dirs();
  try {
    const logo = join(t.root, 'logo.png');
    writeFileSync(logo, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]));
    const env = { ...t.env, CS_WINDOW_ICON_LOGO: logo };
    const f = fakes({ xwins: [{ id: '0x7', pid: 10, name: '[4] chrome-shared window abcd-1 — s - Google Chrome' }, { id: '0x8', pid: 10, name: '[9] other - Google Chrome' }] });
    const args = { d: f.d, port: 9300, key: 'abcd-1', session: { name: 'CREK - Rekrutacje automatyczne v2', cwd: '/p' }, icon: ICON({ session_name: { words: 1, max_chars: 6 } }),
      tabs: async () => [{ tab: 4, title: 'x' }], env, platform: 'linux', has: all, exec: f.exec, sleep: async () => {} };
    const r = await applyWindowIcon(args);
    assert.equal(r.applied, true, r.warnings.join());
    assert.deepEqual(r.lines, ['CREK']);
    assert.equal(r.xid, '0x7');
    const base = 'chrome-shared-window-9300-abcd-1';
    const pngsOf = () => readdirSync(t.env.CS_WINDOW_ICON_DIR).filter((n) => n.endsWith('.png'));
    assert.equal(pngsOf().length, 1);
    assert.match(pngsOf()[0], new RegExp(`^${base}\\.[0-9a-f]{8}\\.png$`));
    assert.equal(readFileSync(join(t.env.CS_WINDOW_ICON_DIR, pngsOf()[0]), 'utf8'), 'PNG');
    assert.match(readFileSync(join(t.env.CS_APPLICATIONS_DIR, `${base}.desktop`), 'utf8'), /Name=CREK \(chrome-shared\)/);
    assert.ok(f.calls.some((c) => c[0].startsWith('kbuildsycoca')));
    assert.deepEqual(f.calls.at(-1), ['xprop', '-id', '0x7', '-f', '_KDE_NET_WM_DESKTOP_FILE', '8u', '-set', '_KDE_NET_WM_DESKTOP_FILE', base]);
    assert.equal(r.logo, logo);
    assert.match(readFileSync(join(t.env.CS_APPLICATIONS_DIR, `${base}.desktop`), 'utf8'), /X-Chrome-Shared-Stamp=.*logo\.png/);
    assert.equal(readFileSync(join(t.env.CS_WINDOW_ICON_DIR, `${base}.xid`), 'utf8').trim(), '0x7');
    // The same text again, the window still marked: not drawn, not searched — one xprop.
    const calls = f.calls.length;
    const fastExec = (cmd, a) => { f.calls.push([cmd, ...a]); return `_KDE_NET_WM_DESKTOP_FILE(UTF8_STRING) = "${base}"`; };
    const again = await applyWindowIcon({ ...args, exec: fastExec });
    assert.equal(again.applied, true);
    assert.equal(again.cached, true);
    assert.equal(f.d.evaluated, 1);
    assert.equal(f.calls.length, calls + 1);
    // The window lost the property (another window got the id): searched and marked again, not drawn.
    const again2 = await applyWindowIcon(args);
    assert.equal(again2.applied, true);
    assert.equal(again2.cached, undefined);
    assert.equal(f.d.evaluated, 1);
    // A different text (another session in the same window): drawn again.
    await applyWindowIcon({ ...args, session: { name: 'Gry 3D', cwd: '/p' } });
    assert.equal(f.d.evaluated, 2);
    assert.match(readFileSync(join(t.env.CS_APPLICATIONS_DIR, `${base}.desktop`), 'utf8'), /Name=Gry \(chrome-shared\)/);
    assert.equal(pngsOf().length, 1, 'the old PNG is gone, the new one has another name');
    assert.ok(readFileSync(join(t.env.CS_APPLICATIONS_DIR, `${base}.desktop`), 'utf8').includes(`Icon=${join(t.env.CS_WINDOW_ICON_DIR, pngsOf()[0])}`));
  } finally { t.done(); }
});

test('applyWindowIcon: unsupported desktop, no window found — warnings, nothing breaks', async () => {
  const t = dirs();
  try {
    const f = fakes({ xwins: [{ id: '0x8', pid: 10, name: '[9] other - Google Chrome' }] });
    const base = { d: f.d, port: 9300, key: 'abcd-1', session: { name: 'CREK', cwd: '/p' }, icon: ICON(),
      tabs: async () => [{ tab: 4, title: 'x' }], has: all, exec: f.exec, sleep: async () => {}, findTries: 2 };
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

const ANCHOR_URL = 'file:///p/chrome-shared-anchor.html?anchor=abcd-1&mode=shared&role=main&session=s';
const page = (target_id, url, title) => ({ target_id, type: 'page', url, title });
const pickOpts = { tabNumber, isAnchor: (t) => !!parseAnchor(t) };

test('pickNewPage: the newest tab of the URL, then of the host, then any; never an anchor', () => {
  const targets = [
    page('A', ANCHOR_URL, '[1] chrome-shared window abcd-1'),
    page('B', 'https://example.com/', '[5] Example'),
    page('C', 'https://example.com/#x', '[9] Example'),
    page('D', 'https://example.com/login', '[12] Login'),
    page('E', 'https://other.org/', '[3] Other'),
    { target_id: 'S', type: 'service_worker', url: 'https://example.com/', title: '' },
  ];
  assert.equal(pickNewPage(targets, 'https://example.com/', pickOpts).target_id, 'C'); // hash ignored, highest [N]
  assert.equal(pickNewPage(targets, 'https://example.com/redirected', pickOpts).target_id, 'D'); // same host
  assert.equal(pickNewPage(targets, 'https://nowhere.test/', pickOpts).target_id, 'D'); // any: the newest
  assert.equal(pickNewPage([page('X', 'https://a.test/', 'A'), page('Y', 'https://a.test/', 'A')], 'https://a.test/', pickOpts).target_id, 'Y');
  assert.equal(pickNewPage([page('A', ANCHOR_URL, '[1] x')], ANCHOR_URL, pickOpts), null);
});

test('windowKey and openKeys: anchor ids and w<window id>', async () => {
  assert.equal(windowKey({ anchorId: 'abcd-1', windowId: 5 }), 'abcd-1');
  assert.equal(windowKey({ windowId: 5 }), 'w5');
  const keys = await openKeys({
    targets: [page('A', ANCHOR_URL, '[1] a'), page('B', 'https://x.test/', '[2] b'), { target_id: 'S', type: 'service_worker', url: '', title: '' }],
    windowOf: async (id) => ({ A: 7, B: 8 }[id]),
    isAnchorId: (t) => parseAnchor(t)?.id ?? null,
  });
  assert.deepEqual([...keys].sort(), ['abcd-1', 'w7', 'w8']);
});

// The hook must cost nothing while the module is off: it may read the config, never the browser.
const HOOK = fileURLToPath(new URL('../hooks/session-window', import.meta.url));
async function hookRun(cfg, extraEnv = {}) {
  const t = dirs();
  const server = createServer((s) => { server.hits++; s.destroy(); });
  server.hits = 0;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const user = join(t.root, 'user.json');
    writeFileSync(user, JSON.stringify(cfg));
    const env = { ...process.env, ...t.env, ...extraEnv, CS_USER_CONFIG: user, CS_CHROME_PORT: String(server.address().port), CS_PROXY_PORT: '1', CLAUDE_PROJECT_DIR: t.root };
    const started = Date.now();
    const child = spawn(process.execPath, [HOOK], { env, cwd: t.root, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end(JSON.stringify({ cwd: t.root, session_id: 's', tool_name: 'mcp__plugin_chrome-shared_browser__new_page', tool_input: { url: 'https://example.com/' } }));
    let out = '';
    child.stdout.on('data', (b) => { out += b; });
    const code = await new Promise((r) => child.on('exit', r));
    return { code, out, ms: Date.now() - started, hits: server.hits };
  } finally { server.close(); t.done(); }
}

test('hook: module off (the default) — exits at once, never touches the browser', async () => {
  const r = await hookRun({ version: 1, chrome_shared_version: '1.9.0', window: { mode: 'off' } });
  assert.deepEqual([r.code, r.out, r.hits], [0, '', 0]);
  const r2 = await hookRun({ version: 1, chrome_shared_version: '1.9.0', window: { mode: 'shared' }, experimental: { window_icon: { enabled: false } } });
  assert.deepEqual([r2.code, r2.out, r2.hits], [0, '', 0]);
});

test('hook: module on but an unsupported desktop, or a broken config — no browser either', async () => {
  const on = { version: 1, chrome_shared_version: '1.9.0', experimental: { window_icon: { enabled: true } } };
  const r = await hookRun(on, { XDG_CURRENT_DESKTOP: 'GNOME', XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' });
  assert.deepEqual([r.code, r.out, r.hits], [0, '', 0]);
  const broken = await hookRun({ ...on, experimental: { window_icon: { enabled: 'yes' } } }, { XDG_CURRENT_DESKTOP: 'KDE', XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' });
  assert.deepEqual([broken.code, broken.out, broken.hits], [0, '', 0]);
});

test('hook: module on, supported desktop — asks the browser (and stays silent when it is not Chrome)', async () => {
  const on = { version: 1, chrome_shared_version: '1.9.0', experimental: { window_icon: { enabled: true } } };
  const r = await hookRun(on, { XDG_CURRENT_DESKTOP: 'KDE', XDG_SESSION_TYPE: 'x11', DISPLAY: ':0', WAYLAND_DISPLAY: '' });
  assert.equal(r.code, 0);
  assert.equal(r.out, '');
  // Only where xprop and kbuildsycoca exist does it get as far as the browser.
  if (spawnSync('sh', ['-c', 'command -v xprop && (command -v kbuildsycoca6 || command -v kbuildsycoca5)']).status === 0) assert.ok(r.hits >= 1);
});

test('iconLines: a name Claude Code derived ("derived") counts as no name; "user" or no nameSource is the user\'s', () => {
  const cwd = '/home/u/Claude/Rekrutacje';
  const derived = iconLines(ICON(), { name: 'rekrutacje-96', name_source: 'derived', cwd });
  assert.deepEqual(derived.lines, ['Rekrutacje']); // directory.max_chars 10
  assert.equal(derived.source, 'directory');
  assert.match(derived.warnings.join(), /derived by Claude Code/);
  assert.deepEqual(iconLines(ICON({ directory: { max_chars: 4 } }), { name: 'rekrutacje-96', name_source: 'derived', cwd }).lines, ['Rekr']);
  const user = iconLines(ICON({ session_name: { words: 1, max_chars: 6 } }), { name: 'CREK - Rekrutacje automatyczne v2', name_source: 'user', cwd });
  assert.deepEqual([user.lines, user.source, user.warnings], [['CREK'], 'session_name', []]);
  const old = iconLines(ICON(), { name: 'rekrutacje-96', cwd }); // no nameSource: older Claude Code
  assert.deepEqual([old.lines, old.source], [['rekru'], 'session_name']);
  assert.deepEqual(iconLines(ICON(), { name: 'rekrutacje-96', name_source: null, cwd }).lines, ['rekru']);
});

test('sessionInfo passes nameSource through, so iconLines can tell a derived name', async () => {
  const { sessionInfo } = await import('../lib/cs-session.mjs');
  const t = dirs();
  try {
    writeFileSync(join(t.root, '4242.json'), JSON.stringify({ pid: 4242, name: 'rekrutacje-96', nameSource: 'derived', cwd: '/home/u/Claude/Rekrutacje' }));
    const s = sessionInfo({ env: { CLAUDE_CODE_SESSION_ID: 'x', CLAUDE_PID: '4242' }, dir: t.root });
    assert.equal(s.name_source, 'derived');
    assert.deepEqual(iconLines(ICON(), s).lines, ['Rekrutacje']);
  } finally { t.done(); }
});
