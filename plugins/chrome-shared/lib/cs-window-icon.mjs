// SPDX-License-Identifier: GPL-3.0-only
/**
 * cs-window-icon — EXPERIMENTAL (1.9.0, off by default; config experimental.window_icon):
 * a taskbar icon of its own for each session window, so that the user can tell the windows of
 * different Claude sessions apart in the panel. Independent of anchored windows (window.mode):
 *   - an anchored window gets it on `chrome-shared-window open` (files keyed by the anchor id);
 *   - any window gets it after a session's new_page, from the PostToolUse hook hooks/session-window
 *     (keyed by the anchor id when the window has one, else by the Chrome window id: w<id>).
 *     In window.mode off logged-in pages go to the shared main window: it shows the icon of the
 *     session that opened a tab there last.
 *
 * The icon is the Chrome logo with a short text on it (white, black outline, font size chosen to
 * fit): the first words of the session's name, the name of its directory, or lines from the config.
 *
 * How (KDE Plasma on X11 — the only desktop where it is tested; tmp notes: opcje.md, test T3):
 * every window of one Chrome process has the same WM_CLASS, so the panel matches them all to
 * google-chrome.desktop and shows its icon; an icon set on the window itself (_NET_WM_ICON) loses
 * against the .desktop file. What works per window is to point the window at a .desktop file of its
 * own: the X11 property _KDE_NET_WM_DESKTOP_FILE=<id> plus ~/.local/share/applications/<id>.desktop
 * whose Icon= is the generated PNG. Plasma then shows that icon (and treats the window as an app
 * of its own). Chrome does not touch that property; it lasts as long as the window.
 *
 *   - the logo is never shipped with the plugin: it is read from the user's own Chrome installation
 *     (or the icon theme) when the icon is made; without one (or with CS_WINDOW_ICON_LOGO=none), a plain dark disc;
 *   - the PNG is drawn by the shared Chrome itself (an OffscreenCanvas in a hidden about:blank target),
 *     so no image library is needed and the font is the system's bold sans-serif;
 *   - files: <cache>/window-icons/chrome-shared-window-<port>-<key>.<hash of the text>.png and
 *     <applications>/chrome-shared-window-<port>-<anchor>.desktop (hidden: NoDisplay=true).
 *     They go when the window is closed with chrome-shared-window close; leftovers (a window closed
 *     by hand, a browser restart, a session that died) are swept by the next `open` and, every
 *     minute, by the download keeper — files whose window (anchor id or w<id>) is no longer open in
 *     the browser on that port.
 *
 * Anywhere else (Wayland, GNOME, XFCE, other X11 desktops, Windows, macOS) the module does nothing
 * and says so in one line: the support check is windowIconSupport() below.
 */
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { charCount } from './cs-config.mjs';

export const PREFIX = 'chrome-shared-window';
export const ICON_SIZE = 256;
// Bumped when the drawing changes, so that an icon made by an older version is drawn again.
export const RENDER_VERSION = 2;
export const SWEEP_MIN_AGE_MS = 120_000;

/** The user's own Chrome logo, in order of preference. CS_WINDOW_ICON_LOGO (a PNG) goes first; "none": no logo. */
export const LOGO_CANDIDATES = [
  '/opt/google/chrome/product_logo_256.png',
  '/usr/share/icons/hicolor/256x256/apps/google-chrome.png',
  '/opt/google/chrome-beta/product_logo_256.png',
  '/opt/google/chrome-unstable/product_logo_256.png',
  '/opt/google/chrome/product_logo_128.png',
  '/usr/share/icons/hicolor/128x128/apps/google-chrome.png',
  '/usr/share/icons/hicolor/48x48/apps/google-chrome.png',
];

// ---------------------------------------------------------------- the text

const cut = (s, n) => Array.from(s).slice(0, n).join('').trim();

/** The words of a session's name: runs of non-space characters holding a letter or a digit, without punctuation at their ends. */
export function nameWords(name) {
  return String(name ?? '').split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter((w) => /[\p{L}\p{N}]/u.test(w));
}

/** First `words` words of the name, cut to `maxChars` characters; each word on a line of its own. */
export function linesFromSessionName(name, { words, max_chars: maxChars }) {
  const text = cut(nameWords(name).slice(0, words).join(' '), maxChars);
  return text ? text.split(' ').filter(Boolean) : [];
}

/** The directory's own name, cut to `maxChars` characters; one line. */
export function linesFromDirectory(dir, { max_chars: maxChars }) {
  const text = cut(basename(String(dir ?? '').replace(/[/\\]+$/, '')), maxChars);
  return text ? [text] : [];
}

/**
 * The lines on a window's icon, from the effective experimental.window_icon settings and the
 * session ({name, name_source, cwd}; cs-session sessionInfo). Returns {lines, source, warnings}; no lines → no icon.
 */
export function iconLines(icon, session) {
  const warnings = [];
  if (icon.source === 'text') {
    const lines = (icon.text ?? []).map((l) => String(l).trim()).filter(Boolean).slice(0, 3);
    if (!lines.length) warnings.push('source is "text" but experimental.window_icon.text is not set');
    return { lines, source: 'text', warnings };
  }
  if (icon.source === 'session_name') {
    // A name Claude Code made up from the directory (nameSource "derived", e.g. "rekrutacje-96")
    // counts as no name: the directory's own name is used instead. "user", or no nameSource at all
    // (older Claude Code), is a name the user gave.
    const derived = session.name_source === 'derived';
    const lines = derived ? [] : linesFromSessionName(session.name, icon.session_name);
    if (lines.length) return { lines, source: 'session_name', warnings };
    warnings.push(derived ? `the session has no name of its own ("${session.name}" was derived by Claude Code) — using the directory's name`
      : session.name ? `the session's name "${session.name}" has no word for the icon — using the directory's name`
        : 'the session has no name (yet) — using the directory\'s name');
  }
  const lines = linesFromDirectory(session.cwd, icon.directory);
  if (!lines.length) warnings.push(`no text for the icon: the directory ${JSON.stringify(session.cwd)} has no name`);
  return { lines, source: 'directory', warnings };
}

/**
 * The icon settings for one window. A window a program ordered (owner other than "session", e.g.
 * CREK's work, scan and batch windows) is the program's, shared by sessions: its icon shows the
 * program's name in capitals (CREK), whatever the source setting says. A session's window, or a
 * window without an anchor: the settings as they are.
 */
export function iconSettingsFor(anchor, icon) {
  if (!anchor?.owner || anchor.owner === 'session') return icon;
  return { ...icon, source: 'text', text: [Array.from(anchor.owner.toUpperCase()).slice(0, 10).join('')] };
}

/** The session an anchor tab names ({id, pid, name, name_source, cwd}), for the icon of its window. */
export function sessionFromAnchor(anchor) {
  return { id: anchor?.session ?? null, pid: anchor?.pid ?? null, name: anchor?.name ?? null, name_source: anchor?.name_source ?? null, cwd: anchor?.cwd ?? null };
}

// ---------------------------------------------------------------- where it works

/** Is `cmd` an executable on PATH? */
export function onPath(cmd, env = process.env) {
  for (const dir of String(env.PATH ?? '').split(delimiter).filter(Boolean)) {
    try { accessSync(join(dir, cmd), constants.X_OK); return true; } catch { /* next */ }
  }
  return false;
}

/**
 * Can this desktop show a per-window icon the way this module makes it? EXPERIMENTAL detection:
 * only KDE Plasma on X11 is supported (tested on Plasma 5.27). Returns {supported, reason, sycoca}.
 */
export function windowIconSupport({ platform = process.platform, env = process.env, has = (c) => onPath(c, env) } = {}) {
  const no = (reason) => ({ supported: false, reason, sycoca: null });
  if (platform === 'win32') return no('Windows: per-window icons are not implemented (yet)');
  if (platform === 'darwin') return no('macOS: the Dock has one icon per application, none per window');
  if (platform !== 'linux') return no(`${platform}: not supported`);
  if (env.XDG_SESSION_TYPE === 'wayland' || env.WAYLAND_DISPLAY) return no('a Wayland session: another program cannot give Chrome\'s windows an icon there');
  if (!env.DISPLAY) return no('no X11 display (DISPLAY is not set)');
  const desktops = String(env.XDG_CURRENT_DESKTOP ?? '').split(':').filter(Boolean);
  if (!desktops.some((x) => x.toUpperCase() === 'KDE')) {
    return no(`desktop ${desktops.join(':') || '(unknown: XDG_CURRENT_DESKTOP is not set)'}: only KDE Plasma on X11 is supported so far`);
  }
  if (!has('xprop')) return no('xprop is missing (package x11-utils / xorg-xprop)');
  const sycoca = has('kbuildsycoca6') ? 'kbuildsycoca6' : has('kbuildsycoca5') ? 'kbuildsycoca5' : null;
  if (!sycoca) return no('kbuildsycoca6 / kbuildsycoca5 is missing (KDE cannot be told about the new .desktop file)');
  return { supported: true, reason: null, sycoca };
}

// ---------------------------------------------------------------- files

export function iconPaths(env = process.env, home = homedir()) {
  return {
    icons: env.CS_WINDOW_ICON_DIR ?? join(env.XDG_CACHE_HOME || join(home, '.cache'), 'chrome-shared', 'window-icons'),
    applications: env.CS_APPLICATIONS_DIR ?? join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'applications'),
  };
}

/** The file name (without extension) and desktop-file id of an anchor's icon. */
export function fileBase(port, anchorId) { return `${PREFIX}-${port}-${anchorId}`; }

const oneLine = (s) => String(s ?? '').replace(/[\r\n\t\\]+/g, ' ').trim();

/** The hidden .desktop entry that carries the icon of one window. */
export function desktopEntry({ anchorId, port, lines, icon, session, stamp }) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${oneLine(lines.join(' '))} (chrome-shared)`,
    `Comment=${oneLine(`chrome-shared window ${anchorId} — session ${session.name ?? '?'}, ${session.cwd ?? '?'}`)}`,
    `Icon=${icon}`,
    'Exec=true',
    'NoDisplay=true',
    'StartupNotify=false',
    `X-Chrome-Shared-Anchor=${anchorId}`,
    `X-Chrome-Shared-Port=${port}`,
    `X-Chrome-Shared-Stamp=${oneLine(stamp)}`,
    '',
  ].join('\n');
}

/** The stamp telling whether the files on disk already show these lines. */
export const stampOf = (lines, logo) => JSON.stringify({ v: RENDER_VERSION, lines, logo: logo ?? null });

/** The first readable PNG logo; null when there is none (a plain background is drawn instead). */
export function findLogo({ env = process.env, candidates = LOGO_CANDIDATES } = {}) {
  if (env.CS_WINDOW_ICON_LOGO === 'none') return null; // the plain background, on purpose
  for (const p of [env.CS_WINDOW_ICON_LOGO, ...candidates].filter(Boolean)) {
    try {
      const b = readFileSync(p);
      if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { path: p, bytes: b };
    } catch { /* next */ }
  }
  return null;
}

/**
 * Which icon files of `port` are leftovers: their anchor is not among `openIds` (null: the browser
 * is not running — every file is a leftover) and they are older than `minAgeMs` (a window being
 * opened right now is not swept). `files`: [{dir, name, mtimeMs}].
 */
export function leftovers(files, { port, openIds, now = Date.now(), minAgeMs = SWEEP_MIN_AGE_MS }) {
  const re = new RegExp(`^${PREFIX}-${port}-([A-Za-z0-9_-]+)\\.(?:[0-9a-f]{8}\\.)?(?:desktop|png|xid)$`);
  return files.filter((f) => {
    const m = re.exec(f.name);
    if (!m || now - f.mtimeMs < minAgeMs) return false;
    return !openIds || !openIds.has(m[1]);
  });
}

function listFiles(dirs) {
  const out = [];
  for (const dir of dirs) {
    let names = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!name.startsWith(`${PREFIX}-`)) continue;
      try { out.push({ dir, name, mtimeMs: statSync(join(dir, name)).mtimeMs }); } catch { /* gone */ }
    }
  }
  return out;
}

/** Remove the leftover icon files of `port` (see leftovers()). Returns the removed paths. */
export function sweepWindowIcons({ port, openIds, env = process.env, now, minAgeMs } = {}) {
  const p = iconPaths(env);
  const removed = [];
  for (const f of leftovers(listFiles([p.applications, p.icons]), { port, openIds, now, minAgeMs })) {
    try { unlinkSync(join(f.dir, f.name)); removed.push(join(f.dir, f.name)); } catch { /* gone */ }
  }
  return removed;
}

/** Remove the icon files of one window (closed with chrome-shared-window close); `anchorId` is its key. */
export function removeWindowIcon({ port, anchorId, env = process.env }) {
  const p = iconPaths(env);
  const base = fileBase(port, anchorId);
  const removed = [];
  const pngs = (() => { try { return readdirSync(p.icons).filter((n) => n.startsWith(`${base}.`) && n.endsWith('.png')); } catch { return []; } })();
  for (const f of [join(p.applications, `${base}.desktop`), ...pngs.map((n) => join(p.icons, n)), join(p.icons, `${base}.xid`)]) {
    try { unlinkSync(f); removed.push(f); } catch { /* not there */ }
  }
  return removed;
}

// ---------------------------------------------------------------- X11 windows

/** Window ids from `xprop -root _NET_CLIENT_LIST`. */
export function parseClientList(text) {
  return (String(text).split('#')[1] ?? '').match(/0x[0-9a-f]+/gi) ?? [];
}

function unquote(v) {
  const m = /^"(.*)"$/s.exec(v.trim());
  return m ? m[1].replace(/\\(.)/g, '$1') : v.trim();
}

/** {pid, wmClass: [instance, class], name} from `xprop -id W _NET_WM_PID WM_CLASS _NET_WM_NAME`. */
export function parseWindowProps(text) {
  const out = { pid: null, wmClass: [], name: null };
  for (const line of String(text).split('\n')) {
    const m = /^([A-Z_]+)\([A-Z0-9_]+\) = (.*)$/.exec(line);
    if (!m) continue;
    if (m[1] === '_NET_WM_PID') out.pid = Number(m[2]) || null;
    else if (m[1] === 'WM_CLASS') out.wmClass = [...m[2].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1].replace(/\\(.)/g, '$1'));
    else if (m[1] === '_NET_WM_NAME') out.name = unquote(m[2]);
  }
  return out;
}

/**
 * The X11 window that shows one of `tabs` (the tabs of the Chrome window, [{tab, title}]). Chrome
 * names its X11 window after the active tab ("<title> - Google Chrome"); a tab's [N] is unique in
 * the browser, so "[N] " at the start is enough; a tab without [N] matches by its whole title.
 * Only windows of the browser's process (`pid`, when known) and of a Chrome class count.
 * Returns {xid, reason}: xid null when no window or more than one matches.
 */
export function pickXWindow(xwins, { pid = null, tabs }) {
  const chrome = xwins.filter((w) => w.name && (pid == null || w.pid === pid) && w.wmClass.some((c) => /chrom/i.test(c)));
  const hits = chrome.filter((w) => tabs.some((t) => (t.tab != null
    ? w.name === `[${t.tab}]` || w.name.startsWith(`[${t.tab}] `)
    : !!t.title && (w.name === t.title || w.name.startsWith(`${t.title} - `)))));
  if (hits.length === 1) return { xid: hits[0].id, reason: null };
  return { xid: null, reason: hits.length ? `${hits.length} X11 windows match the tabs of this window` : 'no X11 window shows a tab of this window (yet)' };
}

function run(cmd, args, { timeout = 10000 } = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} ${args[0] ?? ''} failed: ${(r.stderr || '').trim().slice(0, 200)}`);
  return r.stdout;
}

/** Every managed X11 window with its pid, class and name. */
export function listXWindows(exec = run) {
  return parseClientList(exec('xprop', ['-root', '_NET_CLIENT_LIST'])).map((id) => {
    try { return { id, ...parseWindowProps(exec('xprop', ['-id', id, '_NET_WM_PID', 'WM_CLASS', '_NET_WM_NAME'])) }; } catch { return null; }
  }).filter(Boolean);
}

// ---------------------------------------------------------------- drawing (in the browser)

/**
 * The expression that draws the icon in a page of the shared Chrome and returns {png (base64),
 * sizes (font px per line), strokes}: the logo (a data: URL, so the canvas is not tainted) or a
 * plain dark disc, then the lines in white with a black outline (the style the user chose).
 *
 * Font size (1.9.0, second version — the first left the text small: one size for all lines in a
 * 92 % × 82 % box, each line as tall as the tallest letter and deepest descender of ANY line):
 *   - the text box is 97 % of the width and 94 % of the height, the outline counted in;
 *   - each line is measured by its own ink (a line without descenders takes no room for them);
 *   - step 1: the largest size, the same for every line, at which the widest line fits the width and
 *     all lines (with a gap of 5 % of the size) fit the height;
 *   - step 2: when the height still has room (the width stopped step 1), the shorter lines grow on
 *     their own — the smallest first, 1 px at a time — up to 1.25 × the step-1 size, while they fit
 *     the width and the whole text fits the height. So "CREK / v2" gets a larger "v2", but no line
 *     dwarfs the others.
 *   - the outline is 1/9 of the font size (at least 2 px), as in the chosen sample.
 */
export function renderExpression({ logo, lines, size = ICON_SIZE }) {
  return `(async () => {
  const S = ${size}, lines = ${JSON.stringify(lines)}, logo = ${JSON.stringify(logo)};
  const BOX_W = S * 0.97, BOX_H = S * 0.94, GROW = 1.25, MIN = 6;
  const c = new OffscreenCanvas(S, S), g = c.getContext('2d');
  if (logo) {
    const bmp = await createImageBitmap(await (await fetch(logo)).blob());
    g.drawImage(bmp, 0, 0, S, S);
  } else {
    g.beginPath(); g.arc(S / 2, S / 2, S * 0.48, 0, 2 * Math.PI);
    g.fillStyle = '#3c4043'; g.fill(); g.lineWidth = S * 0.03; g.strokeStyle = '#9aa0a6'; g.stroke();
  }
  const font = (px) => 'bold ' + px + 'px sans-serif';
  const strokeOf = (px) => Math.max(2, Math.round(px / 9));
  const box = (l, px) => {
    g.font = font(px);
    const m = g.measureText(l), st = strokeOf(px);
    return { px, st, m, w: m.actualBoundingBoxLeft + m.actualBoundingBoxRight + 2 * st,
      h: m.actualBoundingBoxAscent + m.actualBoundingBoxDescent + 2 * st };
  };
  const gapOf = (sizes) => Math.round(Math.min(...sizes) * 0.05);
  const height = (sizes) => lines.reduce((a, l, i) => a + box(l, sizes[i]).h, 0) + gapOf(sizes) * (lines.length - 1);
  const fitsW = (l, px) => box(l, px).w <= BOX_W;
  let p = 220;
  while (p > MIN && !(lines.every((l) => fitsW(l, p)) && height(lines.map(() => p)) <= BOX_H)) p -= 1;
  if (p <= MIN) throw new Error('the text does not fit on the icon');
  const sizes = lines.map(() => p);
  for (let grown = true; grown;) {
    grown = false;
    const order = lines.map((_, i) => i).sort((a, b) => sizes[a] - sizes[b]);
    for (const i of order) {
      const next = sizes[i] + 1;
      if (next > Math.floor(p * GROW) || !fitsW(lines[i], next)) continue;
      const trial = sizes.slice(); trial[i] = next;
      if (height(trial) > BOX_H) continue;
      sizes[i] = next; grown = true; break;
    }
  }
  const boxes = lines.map((l, i) => box(l, sizes[i]));
  const gap = gapOf(sizes);
  let top = (S - height(sizes)) / 2;
  g.textAlign = 'left'; g.textBaseline = 'alphabetic'; g.lineJoin = 'round';
  g.strokeStyle = '#000'; g.fillStyle = '#fff';
  for (const [i, l] of lines.entries()) {
    const b = boxes[i];
    g.font = font(b.px); g.lineWidth = 2 * b.st;
    const x = (S - (b.m.actualBoundingBoxLeft + b.m.actualBoundingBoxRight)) / 2 + b.m.actualBoundingBoxLeft;
    const y = top + b.st + b.m.actualBoundingBoxAscent;
    g.strokeText(l, x, y); g.fillText(l, x, y);
    top += b.h + gap;
  }
  const bytes = new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { png: btoa(bin), sizes, strokes: boxes.map((b) => b.st) };
})()`;
}

// ---------------------------------------------------------------- which window

/** The key of a window's icon files: its anchor id when it has an anchor tab, else `w<Chrome window id>`. */
export const windowKey = ({ anchorId = null, windowId }) => anchorId ?? `w${windowId}`;

/**
 * The tab a `new_page` just opened, among the browser's page targets ([{target_id, type, url, title}],
 * cs-window driver format): the pages showing the asked URL (hash ignored), else the pages of its
 * host (a redirect), else every page; of those, the newest — the highest [N] (the tab-numbering
 * extension counts up), else the last one listed. Anchor tabs never count. null when there is none.
 */
export function pickNewPage(targets, url, { tabNumber, isAnchor }) {
  const pages = targets.filter((t) => t.type === 'page' && !isAnchor(t));
  const norm = (u) => { try { const x = new URL(u); x.hash = ''; return x.href; } catch { return null; } };
  const host = (u) => { try { return new URL(u).host; } catch { return null; } };
  const want = norm(url);
  let pool = want ? pages.filter((t) => norm(t.url) === want) : [];
  if (!pool.length && host(url)) pool = pages.filter((t) => host(t.url) === host(url));
  if (!pool.length) pool = pages;
  if (!pool.length) return null;
  const numbered = pool.filter((t) => tabNumber(t.title) != null);
  if (numbered.length) return numbered.reduce((a, b) => (tabNumber(b.title) > tabNumber(a.title) ? b : a));
  return pool.at(-1);
}

/**
 * The keys of every window open in the browser: anchor ids and `w<window id>` of windows with pages.
 * For the sweep: icon files of any other key are leftovers.
 */
export async function openKeys({ targets, windowOf, isAnchorId }) {
  const keys = new Set();
  for (const t of targets.filter((x) => x.type === 'page')) {
    const a = isAnchorId(t);
    if (a) keys.add(a);
    const w = await windowOf(t.target_id).catch(() => null);
    if (w != null) keys.add(`w${w}`);
  }
  return keys;
}

// ---------------------------------------------------------------- applying it

/**
 * Give one Chrome window its icon. `key`: windowKey() of the window (the file names);
 * `tabs()`: the window's tabs now ([{tab, title}]), to find its X11 window;
 * `d`: the cs-window driver (drawHidden, browserPid).
 * The icon is drawn in a hidden about:blank target (never in a web page: no CSP in the way).
 * The X11 window found is remembered next to the icon (<base>.xid): while the text is the same and
 * that window still carries the property, a repeated call costs one xprop.
 * Never throws: returns {applied, lines, source, icon, desktop, xid, logo, warnings}; when it does
 * nothing, `warnings` says why in one line each.
 */
export async function applyWindowIcon({ d, port, key, session, icon, tabs, env = process.env, platform = process.platform,
  has = undefined, exec = run, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), findTries = 20 }) {
  const result = { applied: false, lines: [], source: null, icon: null, desktop: null, xid: null, logo: null, warnings: [] };
  const support = windowIconSupport({ platform, env, ...(has ? { has } : {}) });
  if (!support.supported) { result.warnings.push(`experimental.window_icon is on, but not supported here — ${support.reason}; nothing done`); return result; }
  const t = iconLines(icon, session);
  Object.assign(result, { lines: t.lines, source: t.source });
  result.warnings.push(...t.warnings);
  if (!t.lines.length) return result;
  try {
    const p = iconPaths(env);
    const base = fileBase(port, key);
    const desktop = join(p.applications, `${base}.desktop`);
    const xidFile = join(p.icons, `${base}.xid`);
    const logo = findLogo({ env });
    const stamp = stampOf(t.lines, logo?.path);
    // The PNG's name carries a hash of what it shows: a panel that caches icons by path (Plasma
    // does) sees a new path when the text changes (another session in the same window).
    const png = join(p.icons, `${base}.${createHash('sha256').update(stamp).digest('hex').slice(0, 8)}.png`);
    let current = false;
    try { current = existsSync(png) && readFileSync(desktop, 'utf8').includes(`X-Chrome-Shared-Stamp=${oneLine(stamp)}\n`); } catch { current = false; }
    Object.assign(result, { icon: png, desktop, logo: logo?.path ?? null });
    if (current) {
      // Fast path: same text, and the remembered X11 window still points at this entry.
      let xid = null;
      try { xid = readFileSync(xidFile, 'utf8').trim(); } catch { xid = null; }
      if (xid && /^0x[0-9a-f]+$/i.test(xid)) {
        let has = '';
        try { has = exec('xprop', ['-id', xid, '_KDE_NET_WM_DESKTOP_FILE']); } catch { has = ''; }
        if (has.includes(`"${base}"`)) return Object.assign(result, { applied: true, xid, cached: true });
      }
    } else {
      if (!logo) result.warnings.push('no Chrome logo found on this system — a plain background is used');
      const dataUrl = logo ? `data:image/png;base64,${logo.bytes.toString('base64')}` : null;
      const drawn = await d.drawHidden(renderExpression({ logo: dataUrl, lines: t.lines }));
      mkdirSync(p.icons, { recursive: true });
      mkdirSync(p.applications, { recursive: true });
      try { for (const n of readdirSync(p.icons)) if (n.startsWith(`${base}.`) && n.endsWith('.png')) unlinkSync(join(p.icons, n)); } catch { /* none */ }
      writeFileSync(png, Buffer.from(drawn.png, 'base64'));
      writeFileSync(desktop, desktopEntry({ anchorId: key, port, lines: t.lines, icon: png, session, stamp }));
      try { exec(support.sycoca, [], { timeout: 60000 }); } catch (err) { result.warnings.push(`${support.sycoca}: ${err.message}`); }
    }
    const pid = await d.browserPid().catch(() => null);
    let pick = { xid: null, reason: 'not looked for' };
    for (let i = 0; i < findTries; i++) {
      pick = pickXWindow(listXWindows(exec), { pid, tabs: await tabs() });
      if (pick.xid) break;
      await sleep(250);
    }
    if (!pick.xid) { result.warnings.push(`window icon: ${pick.reason} — the icon files are ready, but the window was not marked`); return result; }
    exec('xprop', ['-id', pick.xid, '-f', '_KDE_NET_WM_DESKTOP_FILE', '8u', '-set', '_KDE_NET_WM_DESKTOP_FILE', base]);
    try { writeFileSync(xidFile, `${pick.xid}\n`); } catch { /* only a shortcut */ }
    Object.assign(result, { applied: true, xid: pick.xid });
  } catch (err) {
    result.warnings.push(`window icon failed: ${err.message}`);
  }
  return result;
}
