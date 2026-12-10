// SPDX-License-Identifier: GPL-3.0-only
/**
 * cs-window-desktop — EXPERIMENTAL (1.9.0, off by default; config experimental.window_desktop):
 * a session window is moved to one virtual desktop (workspace) when it opens, so that the browser
 * windows of Claude sessions do not land on the desktop the user is working on. Independent of
 * anchored windows (window.mode) and of the window icon:
 *   - an anchored window is moved on `chrome-shared-window open` when that command opens it;
 *   - any other window after the session's new_page opened it as a new window (the PostToolUse hook
 *     hooks/session-window). A tab added to a window that was open already (the shared main window
 *     in window.mode off) never moves that window. A window is moved once: moved back by hand, it stays.
 *
 * How (the X11 standard, EWMH; tested on KDE Plasma 5.27 on X11 — tmp notes: pulpit/raport.md):
 *   - the desktops: `xprop -root` _NET_SUPPORTED (must hold _NET_WM_DESKTOP), _NET_NUMBER_OF_DESKTOPS,
 *     _NET_DESKTOP_NAMES. The property counts from 0; the config and the messages count from 1,
 *     as every desktop switcher (KDE, GNOME, XFCE, Windows) shows them. "last" / "last-N" count
 *     back from the number of desktops at the moment the window is moved;
 *   - the window: the X11 window of the Chrome window, found by the [N] / title of its tabs among the
 *     windows of the browser's process (the same search as the window icon);
 *   - the move: a _NET_WM_DESKTOP client message to the window manager — `xdotool
 *     set_desktop_for_window` or `wmctrl -i -r … -t …`. Setting the property with xprop does not
 *     move anything (KWin ignores it: test T3b). Then the property is read back: a window manager
 *     that ignored the request gets a warning, not a silent success.
 *   - the user's current desktop is never switched and desktops are never created or removed.
 *
 * Where: wherever Chrome's window is an X11 window and the window manager offers EWMH desktops —
 * KDE, GNOME, XFCE and most X11 desktops; under Wayland only through Xwayland (chrome-shared runs
 * Chrome with --ozone-platform=x11), which KDE and GNOME serve as an X11 window manager (untested).
 * Sway and Hyprland offer no EWMH desktops to X11 windows (their own IPC would be needed — not
 * implemented); Windows lets a program move only its own windows between virtual desktops; macOS
 * has no public interface for Spaces. There: one warning line and nothing else.
 */
import { onPath, pickXWindow, listXWindows } from './cs-window-icon.mjs';
import { spawnSync } from 'node:child_process';

/** 0xFFFFFFFF in _NET_WM_DESKTOP: the window is on every desktop. */
export const ALL_DESKTOPS = 0xFFFFFFFF;

/** The program that sends the move request: xdotool, else wmctrl, else null. */
export function desktopTool(has) {
  return has('xdotool') ? 'xdotool' : has('wmctrl') ? 'wmctrl' : null;
}

/**
 * Can this system move a window of another program to a virtual desktop? The part that needs no
 * X11 call (platform, display, tools); whether the window manager offers EWMH desktops is read
 * when a window is moved (readDesktops). Returns {supported, reason, tool}.
 */
export function windowDesktopSupport({ platform = process.platform, env = process.env, has = (c) => onPath(c, env) } = {}) {
  const no = (reason) => ({ supported: false, reason, tool: null });
  if (platform === 'win32') return no('Windows: a program may move only its own windows between virtual desktops (IVirtualDesktopManager)');
  if (platform === 'darwin') return no('macOS: there is no public interface to move another program\'s window to a Space');
  if (platform !== 'linux') return no(`${platform}: not supported`);
  if (!env.DISPLAY) return no('no X11 display (DISPLAY is not set): the browser\'s windows are not X11 windows here');
  if (!has('xprop')) return no('xprop is missing (package x11-utils / xorg-xprop)');
  const tool = desktopTool(has);
  if (!tool) return no('xdotool or wmctrl is needed to move a window (package xdotool)');
  return { supported: true, reason: null, tool };
}

// ---------------------------------------------------------------- the desktops

const unquote = (s) => s.replace(/\\(.)/g, '$1');

/**
 * {ewmh, count, names, current} from `xprop -root _NET_SUPPORTED _NET_NUMBER_OF_DESKTOPS
 * _NET_DESKTOP_NAMES _NET_CURRENT_DESKTOP`. ewmh: the window manager takes _NET_WM_DESKTOP requests
 * and says how many desktops there are. names: as many as it lists (may be fewer than count, or none).
 */
export function parseRootDesktops(text) {
  const out = { ewmh: false, count: 0, names: [], current: null };
  let supported = [];
  for (const line of String(text).split('\n')) {
    const m = /^([A-Z_]+)\([A-Z0-9_]+\) = (.*)$/.exec(line);
    if (!m) continue;
    if (m[1] === '_NET_SUPPORTED') supported = m[2].split(',').map((x) => x.trim());
    else if (m[1] === '_NET_NUMBER_OF_DESKTOPS') out.count = Number(m[2]) || 0;
    else if (m[1] === '_NET_CURRENT_DESKTOP') out.current = Number.isFinite(Number(m[2])) ? Number(m[2]) : null;
    else if (m[1] === '_NET_DESKTOP_NAMES') out.names = [...m[2].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => unquote(x[1]));
  }
  out.ewmh = supported.includes('_NET_WM_DESKTOP') && out.count > 0;
  return out;
}

/** The desktops as the window manager reports them now. */
export function readDesktops(exec) {
  return parseRootDesktops(exec('xprop', ['-root', '_NET_SUPPORTED', '_NET_NUMBER_OF_DESKTOPS', '_NET_DESKTOP_NAMES', '_NET_CURRENT_DESKTOP']));
}

/** Desktop index (0-based) → "15 (\"Pulpit 15\")": the number as the user counts, and its name when it has one other than the number. */
export function desktopLabel(index, names = []) {
  const name = names[index];
  return `${index + 1}${name && name !== String(index + 1) ? ` ("${name}")` : ''}`;
}

/** The desktops for a message: 1 "Desktop 1", 2 "Desktop 2", … (at most `max`). */
export function describeDesktops({ count, names }, max = 20) {
  const all = Array.from({ length: count }, (_, i) => (names[i] ? `${i + 1} "${names[i]}"` : `${i + 1}`));
  return all.length > max ? `${all.slice(0, max).join(', ')}, … (${count} in all)` : all.join(', ');
}

const norm = (s) => String(s).normalize('NFC').trim().toLocaleLowerCase();

/**
 * "last" → 0, "last-2" → 2 (how many desktops before the last one); null when `want` is not of that
 * form. Case and spaces around "-" do not matter. Checked against the desktop count when used.
 */
export function relativeToLast(want) {
  const m = typeof want === 'string' ? /^last(?:\s*-\s*(\d+))?$/i.exec(want.trim()) : null;
  return m ? Number(m[1] ?? 0) : null;
}

/**
 * The 0-based index of the desktop the config asks for. `want`: a number (1 = the first), "last" /
 * "last-N" (the last desktop / N before it, counted from the number of desktops at that moment; this
 * wins over a desktop that happens to be named so) or a name (matched without regard to case; a name
 * of digits only that no desktop has counts as a number, so "15" finds the 15th desktop even when it
 * is named "Desktop 15"); `ifMissing`: "stay" | "last" — also when "last-N" points before the first.
 * Returns {index, label, warning}: index null — leave the window where it is (warning says why).
 */
export function resolveDesktop(want, desktops, ifMissing = 'stay') {
  const { count, names } = desktops;
  let index = null;
  const back = relativeToLast(want);
  if (typeof want === 'number') index = Number.isInteger(want) && want >= 1 && want <= count ? want - 1 : null;
  else if (back != null) index = count - 1 - back >= 0 ? count - 1 - back : null;
  else if (typeof want === 'string' && want.trim()) {
    const i = names.findIndex((n) => norm(n) === norm(want));
    if (i >= 0 && i < count) index = i;
    else if (/^\d+$/.test(want.trim()) && Number(want) >= 1 && Number(want) <= count) index = Number(want) - 1;
  } else {
    return { index: null, label: null, warning: 'experimental.window_desktop.desktop is not set — no desktop to move the window to' };
  }
  if (index != null) return { index, label: desktopLabel(index, names), warning: null };
  const there = `there ${count === 1 ? 'is 1' : `are ${count}`}`;
  const what = typeof want === 'number' ? `desktop ${want} does not exist (${there})`
    : back != null ? `"${want.trim()}" points before the first desktop (${there})`
      : `no desktop is named "${want.trim()}"`;
  const list = `desktops: ${describeDesktops(desktops)}`;
  if (ifMissing === 'last' && count > 0) {
    return { index: count - 1, label: desktopLabel(count - 1, names), warning: `${what} — the last one, ${desktopLabel(count - 1, names)}, is used instead (if_missing: "last"); ${list}` };
  }
  return { index: null, label: null, warning: `${what} — the window is left where it opens (if_missing: "stay"); ${list}` };
}

// ---------------------------------------------------------------- one window

/** The desktop index of a window from `xprop -id W _NET_WM_DESKTOP`: a number, ALL_DESKTOPS, or null when not set. */
export function parseWindowDesktop(text) {
  const m = /_NET_WM_DESKTOP\(CARDINAL\) = (\d+)/.exec(String(text));
  return m ? Number(m[1]) : null;
}

/** The command that asks the window manager to move X11 window `xid` to desktop `index` (0-based). */
export function moveCommand(tool, xid, index) {
  if (tool === 'xdotool') return ['xdotool', ['set_desktop_for_window', xid, String(index)]];
  if (tool === 'wmctrl') return ['wmctrl', ['-i', '-r', xid, '-t', String(index)]];
  throw new Error(`unknown tool ${tool}`);
}

function run(cmd, args, { timeout = 10000 } = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} ${args[0] ?? ''} failed: ${(r.stderr || '').trim().slice(0, 200)}`);
  return r.stdout;
}

/**
 * Move one Chrome window to the configured desktop. `desk`: the effective
 * experimental.window_desktop settings; `tabs()`: the window's tabs now ([{tab, title}]), to find its
 * X11 window; `d`: the cs-window driver (browserPid). Never throws: returns {applied, desktop (label),
 * index, from, xid, already, warnings}; when it does nothing, `warnings` says why in one line each.
 */
export async function applyWindowDesktop({ d, desk, tabs, env = process.env, platform = process.platform,
  has = undefined, exec = run, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), findTries = 20, checkTries = 10 }) {
  const result = { applied: false, desktop: null, index: null, from: null, xid: null, already: false, warnings: [] };
  const support = windowDesktopSupport({ platform, env, ...(has ? { has } : {}) });
  const off = (reason) => { result.warnings.push(`experimental.window_desktop is on, but not supported here — ${reason}; nothing done`); return result; };
  if (!support.supported) return off(support.reason);
  try {
    const desktops = readDesktops(exec);
    if (!desktops.ewmh) {
      const wayland = env.XDG_SESSION_TYPE === 'wayland' || !!env.WAYLAND_DISPLAY;
      return off(`the window manager offers no virtual desktops to X11 windows (EWMH _NET_WM_DESKTOP)${wayland ? ' — e.g. Sway or Hyprland, where only their own interface (swaymsg, hyprctl) could move it, which is not implemented' : ''}`);
    }
    const want = resolveDesktop(desk.desktop, desktops, desk.if_missing);
    if (want.warning) result.warnings.push(want.warning);
    if (want.index == null) return result;
    Object.assign(result, { desktop: want.label, index: want.index });

    const pid = await d.browserPid().catch(() => null);
    let pick = { xid: null, reason: 'not looked for' };
    for (let i = 0; i < findTries; i++) {
      pick = pickXWindow(listXWindows(exec), { pid, tabs: await tabs() });
      if (pick.xid) break;
      await sleep(250);
    }
    if (!pick.xid) { result.warnings.push(`window desktop: ${pick.reason} — the window was not moved`); return result; }
    result.xid = pick.xid;
    const now = () => { try { return parseWindowDesktop(exec('xprop', ['-id', pick.xid, '_NET_WM_DESKTOP'])); } catch { return null; } };
    result.from = now();
    if (result.from === want.index) return Object.assign(result, { applied: true, already: true });
    const [cmd, args] = moveCommand(support.tool, pick.xid, want.index);
    exec(cmd, args);
    // The request goes to the window manager; the property shows what it did.
    let at = null;
    for (let i = 0; i < checkTries; i++) {
      at = now();
      if (at === want.index) return Object.assign(result, { applied: true });
      await sleep(100);
    }
    const where = at == null ? 'unknown' : at === ALL_DESKTOPS ? 'all desktops' : desktopLabel(at, desktops.names);
    result.warnings.push(`window desktop: the window manager did not move the window to desktop ${want.label} (it is on ${where})`);
  } catch (err) {
    result.warnings.push(`window desktop failed: ${err.message}`);
  }
  return result;
}
