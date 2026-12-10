// SPDX-License-Identifier: GPL-3.0-only
/**
 * cs-window — anchored windows in the shared Chrome: one window per Claude session (by default),
 * shared by the session and all of its agents, found again by its anchor tab; and the windows
 * other programs (plugins) order from chrome-shared for their own work.
 *
 * The ANCHOR is the first tab of the window: assets/chrome-shared-anchor.html with the window's
 * identity in the query string — the anchor id, the mode (shared / isolated), the owner, the role,
 * the session's id, PID, name and working directory, and when it was opened. The page shows these
 * to the user, so anyone looking at the window can tell whose it is and which session opened it.
 *
 * Owners (1.9.0):
 *   - `session` — a Claude session's own window (no `owner` in the URL: the anchors of 1.8.x are
 *                 session windows). Role `main` (the session's default window) or `extra` (another
 *                 window the session asked for). Id `<8 characters of the session id>-<n>`.
 *   - a PROGRAM — a window a plugin ordered: `--owner crek --role work --scope browser`,
 *                 `--owner crek --role scan --name 20261210-2130`. The owner, its role and the
 *                 optional name say what the window is for; the scope says who shares it:
 *                 `session` (the ordering session only) or `browser` (every session — CREK's one
 *                 work window). Its id is fixed: `<owner>-<role>[-<name>][-s<session short>]`
 *                 (`crek-work`, `crek-scan-20261210-2130`), so the same order finds the same window
 *                 again — after a browser restart too, when it is opened anew under the same id.
 *                 Program windows do not depend on the config's window.mode: a program that needs
 *                 a window gets one with anchors off as well.
 *   - LEGACY      — the anchor pages CREK opened itself before it ordered its windows here
 *                 (crek-work-anchor.html, crek-anchor.html?scan=<name>): read as the program windows
 *                 they are (`crek-work`, `crek-scan-<name without crek-scan->`), so a window open
 *                 across the update keeps working. They are never created any more.
 *   - FOREIGN     — anchors of another program declared in the config (anchors.foreign: the
 *                 owner, a piece of the anchor page's URL and the query parameter with the window's
 *                 id). chrome-shared only finds them and opens / lists / closes tabs in them; it
 *                 never creates or closes such a window — that stays with its owner.
 *
 * A window is found by its anchor's URL among the browser's targets — never by a stored window id,
 * a pageId of the MCP engine or the name of an `isolatedContext`. That is what keeps it working
 * when the engine restarts after idling (the engine forgets its isolatedContext names; the anchor
 * tab stays in Chrome) and across processes (each script call, the session and every agent, finds
 * it the same way). One lock (takeLock) covers "find the window, open it when there is none" for
 * every owner.
 *
 * Modes:
 *   - shared   — the window is in the chrome-shared profile (its own, separate from the user's
 *                everyday Chrome) with the logins made in it, but it is not the shared main
 *                window: a new window opened behind the user's (focus: false).
 *                Tabs go into it through the plugin's tab-numbering extension
 *                (chrome.tabs.create({windowId})), because CDP Target.createTarget has no window
 *                parameter and Chrome would put the tab into the window the user used last.
 *   - isolated — the window is a browser context of its own (fresh cookie jar, no logins, not even the chrome-shared profile's), created
 *                over CDP with disposeOnDetach: false; tabs created in that context join it.
 *                Contexts are never disposed (with their window closing it brought Chrome down,
 *                see crek-window.mjs): an emptied context goes with the next browser restart.
 *
 * `d` is the browser driver (cdpDriver below; a fake one in the tests).
 */
import { mkdirSync, rmdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { connect, browserVersion, sleep } from './cs-cdp.mjs';

export const ANCHOR_FILE = 'chrome-shared-anchor.html';
const ASSETS = new URL('../assets/', import.meta.url);
const EXTENSION_NAME = /^Tab Numbers/;

export const SESSION_OWNER = 'session';
export const SCOPES = ['session', 'browser'];
// The anchor pages of CREK before 1.14 (assets/crek-window.mjs opened them itself).
export const LEGACY_CREK_WORK = 'crek-work-anchor.html';
export const LEGACY_CREK_SCAN = 'crek-anchor.html';

// ---------------------------------------------------------------- pure helpers

/** The [N] the plugin's extension puts in front of a tab title; null when there is none. */
export function tabNumber(title) {
  // "[N] title", or just "[N]" for a page without a title of its own.
  const m = /^\[(\d+)\](?: |$)/.exec(String(title ?? '').trimEnd());
  return m ? Number(m[1]) : null;
}

/**
 * An anchor id: `<8 characters of the session id>-<n>` for a session window, `<owner>-<role>…`
 * for a program's; letters, digits, - and _ (they become file names of the window icon too).
 */
export function validAnchorId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/.test(id);
}

/** A program (owner) name: 2–24 lowercase letters and digits, starting with a letter; not `session`. */
export function validOwner(owner) {
  return typeof owner === 'string' && /^[a-z][a-z0-9]{1,23}$/.test(owner) && owner !== SESSION_OWNER;
}

/** A program's role for a window: 1–24 lowercase letters, digits and _, starting with a letter. */
export function validRole(role) {
  return typeof role === 'string' && /^[a-z][a-z0-9_]{0,23}$/.test(role);
}

/** A window's name within its owner and role: 1–80 letters, digits, - and _. */
export function validName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(name);
}

/** The fixed id of a program's window. */
export function programAnchorId({ owner, role, name = null, scope = 'session', short = null }) {
  return [owner, role, name, scope === 'session' ? `s${short}` : null].filter(Boolean).join('-');
}

/** A legacy CREK scan name → the name of its window here (`crek-scan-` is the id's own prefix). */
export function crekScanName(scan) {
  return String(scan ?? '').replace(/^crek-scan-/, '') || null;
}

/** The anchor page's URL for a window. */
export function anchorUrl({ id, mode, role, session, owner = SESSION_OWNER, name = null, scope = null,
  opened = new Date().toISOString() }, assets = ASSETS) {
  const u = new URL(ANCHOR_FILE, assets);
  const q = u.searchParams;
  q.set('anchor', id);
  q.set('mode', mode);
  if (owner !== SESSION_OWNER) q.set('owner', owner);
  q.set('role', role);
  if (owner !== SESSION_OWNER) {
    if (name) q.set('wname', name);
    q.set('scope', scope ?? 'session');
  }
  q.set('session', session.id ?? '');
  if (session.pid) q.set('pid', String(session.pid));
  if (session.name) q.set('name', session.name);
  // "derived" (a name Claude Code made from the directory) or "user": the window icon reads it.
  if (session.name && session.name_source) q.set('name_source', session.name_source);
  if (session.cwd) q.set('cwd', session.cwd);
  q.set('opened', opened);
  return u.href;
}

function fileName(url) {
  try { const u = new URL(url); return u.protocol === 'file:' ? u.pathname.split('/').pop() : null; } catch { return null; }
}

const base = (t, fields) => ({
  session: null, pid: null, name: null, name_source: null, cwd: null, opened: null, wname: null, scope: null, legacy: null, foreign: false,
  ...fields,
  target_id: t.target_id,
  context_id: t.context_id ?? null,
  tab: tabNumber(t.title),
});

/**
 * The window identity a target carries when it is an anchor tab; null otherwise. chrome-shared's
 * own anchors are matched by the file name, not the path: the plugin's path changes with every
 * version, an older anchor still counts. `foreign`: the config's anchors.foreign declarations.
 */
export function parseAnchor(t, { foreign = [] } = {}) {
  if (t?.type !== 'page') return null;
  const file = fileName(t.url);
  let q;
  try { q = new URL(t.url).searchParams; } catch { return null; }
  if (file === ANCHOR_FILE) {
    const id = q.get('anchor');
    if (!validAnchorId(id)) return null;
    const owner = q.get('owner');
    const program = validOwner(owner);
    if (owner && !program) return null;
    let role;
    if (program) {
      role = q.get('role');
      if (!validRole(role)) return null;
    } else role = q.get('role') === 'main' ? 'main' : 'extra';
    return base(t, {
      id,
      mode: q.get('mode') === 'isolated' ? 'isolated' : 'shared',
      owner: program ? owner : SESSION_OWNER,
      role,
      wname: program && validName(q.get('wname')) ? q.get('wname') : null,
      scope: program ? (q.get('scope') === 'browser' ? 'browser' : 'session') : null,
      session: q.get('session') || null,
      pid: q.get('pid') ? Number(q.get('pid')) : null,
      name: q.get('name') || null,
      name_source: q.get('name_source') || null,
      cwd: q.get('cwd') || null,
      opened: q.get('opened') || null,
    });
  }
  if (file === LEGACY_CREK_WORK) {
    return base(t, { id: 'crek-work', mode: 'shared', owner: 'crek', role: 'work', scope: 'browser', legacy: 'crek' });
  }
  if (file === LEGACY_CREK_SCAN) {
    const name = crekScanName(q.get('scan'));
    if (!validName(name)) return null;
    return base(t, { id: `crek-scan-${name}`, mode: 'isolated', owner: 'crek', role: 'scan', wname: name, scope: 'browser', legacy: 'crek' });
  }
  for (const f of foreign) {
    if (!f?.url_contains || !String(t.url).includes(f.url_contains)) continue;
    let id = f.owner;
    let wname = null;
    if (f.id_param) {
      wname = q.get(f.id_param);
      if (!wname || !/^[A-Za-z0-9_-]{1,80}$/.test(wname)) continue;
      id = `${f.owner}-${wname}`;
    }
    if (!validAnchorId(id)) continue;
    // The mode is read from the browser context (anchors() fills it in): the page cannot say it.
    return base(t, { id, mode: null, owner: f.owner, role: 'foreign', wname, foreign: true });
  }
  return null;
}

/** A marker URL a new tab is opened on, so that its target can be found again. */
export function marker(random = Math.random) {
  return `about:blank#chrome-shared-${Date.now().toString(36)}-${Math.floor(random() * 1e9).toString(36)}`;
}

/** The next free anchor id of a session: `<short>-<n>`. */
export function nextAnchorId(short, anchors) {
  let n = 1;
  const taken = new Set(anchors.map((a) => a.id));
  while (taken.has(`${short}-${n}`)) n++;
  return `${short}-${n}`;
}

/** One line about a window, for the user and the agents. */
export function describeAnchor(a) {
  const whose = a.owner === SESSION_OWNER
    ? (a.role === 'main' ? 'session window' : 'extra window')
    : `${a.foreign ? 'foreign window of' : 'window of'} ${a.owner}${a.foreign ? ' (declared in the config)' : `, role ${a.role}${a.wname ? `, name ${a.wname}` : ''}, scope ${a.scope}`}${a.legacy ? ', opened by an older version of it' : ''}`;
  const who = a.session || a.name ? `, opened by session ${a.name ?? '?'} (${a.session ?? '?'}${a.pid ? `, pid ${a.pid}` : ''}), dir ${a.cwd ?? '?'}` : '';
  return `${a.id} — ${a.mode ?? '?'}, ${whose}${who}`;
}

// ---------------------------------------------------------------- windows (driver-based)

/** Every anchor in the browser. `foreign`: the config's anchors.foreign. */
export async function anchors(d, { foreign = [] } = {}) {
  const found = (await d.targets()).map((t) => parseAnchor(t, { foreign })).filter(Boolean);
  if (found.some((a) => a.mode == null)) {
    // A foreign anchor's mode: isolated when its tab is in a browser context of its own.
    const own = new Set(await d.isolatedContexts?.().catch(() => []) ?? []);
    for (const a of found) if (a.mode == null) a.mode = a.context_id && own.has(a.context_id) ? 'isolated' : 'shared';
  }
  return found;
}

/** The window of anchor `id`: {anchor, window_id, warnings}; null when no such anchor is open. */
export async function findWindow(d, id, opts = {}) {
  const found = (await anchors(d, opts)).filter((a) => a.id === id);
  if (!found.length) return null;
  const warnings = found.length > 1 ? [`${found.length} anchors with the id ${id} are open; using the first`] : [];
  const a = found[0];
  return { anchor: a, window_id: await d.windowOf(a.target_id), warnings };
}

async function createWindow(d, { id, mode, role, session, owner, name, scope, front = false }) {
  const url = anchorUrl({ id, mode, role, session, owner, name, scope });
  // Behind the user's window (focus: false), unless the window is for the user to look at now.
  const focus = front ? {} : { focus: false };
  if (mode === 'isolated') {
    const context = await d.createContext();
    await d.create({ url, browserContextId: context, newWindow: true, ...focus });
  } else {
    await d.create({ url, newWindow: true, ...focus });
  }
  for (let i = 0; i < 30; i++) {
    const w = await findWindow(d, id);
    if (w) return w;
    await d.sleep(150);
  }
  throw new Error(`the window of anchor ${id} did not open`);
}

/**
 * A window. Without `owner`: the session's own — without `extra` its main window (the one already
 * open, or a new one in `mode`), with `extra` always a new window with an anchor of its own.
 * With `owner` (a program): the window of that owner, role, name and scope — the one already open
 * (an older version's anchor included), or a new one in `mode` under its fixed id. `front` (a
 * program's window only): a new window opens in front, focused — a window for the user to look at
 * now (CREK's batch of postings); otherwise every window opens behind the user's.
 * Returns {anchor, window_id, created, warnings}.
 */
export async function openWindow(d, session, { mode = 'shared', extra = false, short, owner = null, role = null,
  name = null, scope = 'session', foreign = [], front = false }) {
  if (owner) return openProgramWindow(d, session, { mode, short, owner, role, name, scope, foreign, front });
  const mine = async () => (await anchors(d)).filter((a) => a.owner === SESSION_OWNER && a.session === session.id);
  const findMain = async () => (await mine()).find((a) => a.role === 'main') ?? null;
  if (!extra) {
    const main = await findMain();
    if (main) {
      const w = await findWindow(d, main.id);
      const warnings = [...w.warnings];
      if (main.mode !== mode) warnings.push(`the session's window ${main.id} is already open in ${main.mode} mode (asked: ${mode}); for a separate ${mode} window use --new --${mode}`);
      return { ...w, created: false, warnings };
    }
  }
  const release = await d.lock();
  try {
    if (!extra) {
      const main = await findMain();
      if (main) return { ...(await findWindow(d, main.id)), created: false };
    }
    const id = nextAnchorId(short, await anchors(d, { foreign }));
    const w = await createWindow(d, { id, mode, role: extra ? 'extra' : 'main', session, owner: SESSION_OWNER });
    w.anchor.tab ??= await d.tabNumberOf(w.anchor.target_id, 3000);
    return { ...w, created: true };
  } finally {
    await release();
  }
}

async function openProgramWindow(d, session, { mode, short, owner, role, name, scope, foreign, front }) {
  if (!validOwner(owner)) throw new Error(`not an owner name: ${owner} (2–24 lowercase letters and digits; not "session")`);
  if (!validRole(role)) throw new Error(`not a role: ${role} (1–24 lowercase letters, digits and _)`);
  if (name != null && !validName(name)) throw new Error(`not a window name: ${name} (1–80 letters, digits, - and _)`);
  if (!SCOPES.includes(scope)) throw new Error(`not a scope: ${scope} (session or browser)`);
  if (scope === 'session' && !short) throw new Error('a window of scope session needs the session id (CLAUDE_CODE_SESSION_ID)');
  const id = programAnchorId({ owner, role, name, scope, short });
  if (!validAnchorId(id)) throw new Error(`the window's id would be too long: ${id}`);
  const same = (a) => !a.foreign && a.owner === owner && a.role === role && (a.wname ?? null) === (name ?? null)
    && a.scope === scope && (scope === 'browser' || a.session === session.id);
  const found = async () => {
    const list = (await anchors(d, { foreign })).filter(same);
    // The current anchor before an older version's (legacy) one.
    return list.find((a) => !a.legacy) ?? list[0] ?? null;
  };
  const reuse = async (a) => {
    const w = await findWindow(d, a.id, { foreign });
    const warnings = [...w.warnings];
    if (a.mode !== mode) warnings.push(`the window ${a.id} is already open in ${a.mode} mode (asked: ${mode}); it is used as it is`);
    if (a.legacy) warnings.push(`the window ${a.id} was opened by an older ${a.owner}; it is used until it is closed`);
    return { ...w, created: false, warnings };
  };
  let a = await found();
  if (a) return reuse(a);
  const release = await d.lock();
  try {
    a = await found();
    if (a) return reuse(a);
    const taken = (await anchors(d, { foreign })).find((x) => x.id === id);
    if (taken) throw new Error(`the anchor id ${id} is taken by another window (${describeAnchor(taken)})`);
    const w = await createWindow(d, { id, mode, role, session, owner, name, scope, front });
    w.anchor.tab ??= await d.tabNumberOf(w.anchor.target_id, 3000);
    return { ...w, created: true, warnings: [] };
  } finally {
    await release();
  }
}

/** The tabs of a window, the anchor first: [{target_id, tab, title, url, anchor: bool}]. */
export async function windowTabs(d, win) {
  const all = (await d.targets()).filter((t) => t.type === 'page');
  const out = [];
  for (const t of all) {
    let inside;
    if (win.anchor.mode === 'isolated' && win.anchor.context_id) inside = t.context_id === win.anchor.context_id;
    else inside = (await d.windowOf(t.target_id).catch(() => null)) === win.window_id;
    if (inside) out.push({ target_id: t.target_id, tab: tabNumber(t.title), title: t.title, url: t.url, anchor: t.target_id === win.anchor.target_id });
  }
  return out.sort((a, b) => (b.anchor - a.anchor) || ((a.tab ?? Infinity) - (b.tab ?? Infinity)));
}

async function findByUrl(d, url, tries = 30) {
  for (let i = 0; i < tries; i++) {
    const t = (await d.targets()).find((x) => x.type === 'page' && x.url === url);
    if (t) return t;
    await d.sleep(100);
  }
  return null;
}

/**
 * One new tab in the window, in the background, navigated to `url` — http(s), a local file
 * (file:, e.g. a CV preview) or about:blank (a script's own tab, which it then drives itself).
 * Returns {target_id, tab, url, route, error, closed, warnings}: route `extension` (shared mode, exact),
 * `background` (shared mode without the extension, Chrome happened to put it there),
 * `activate` (the window was brought forward to receive it — takes the focus) or `context`
 * (isolated mode). `error` is the navigation error, if any — then the tab is closed again
 * (`closed: true`, no target): a tab left on Chrome's error page has no [N] and only lingers.
 */
export async function openTab(d, win, url) {
  const warnings = [];
  const mark = marker();
  let id;
  let route;
  let tab = null;
  if (win.anchor.mode === 'isolated') {
    id = await d.create({ url: mark, browserContextId: win.anchor.context_id, background: true });
    route = 'context';
  } else {
    const ext = await d.extCreate?.(win.window_id, mark).catch((err) => { warnings.push(`extension: ${err.message}`); return null; });
    if (ext) {
      const t = await findByUrl(d, mark);
      if (!t) throw new Error('the extension opened a tab the script could not find again');
      id = t.target_id;
      tab = ext.n ?? null;
      route = 'extension';
    } else {
      id = await d.create({ url: mark, background: true });
      if ((await d.windowOf(id)) === win.window_id) route = 'background';
      else {
        await d.close(id);
        await d.activate(win.anchor.target_id);
        id = await d.create({ url: mark, background: true });
        if ((await d.windowOf(id)) !== win.window_id) {
          await d.close(id);
          const err = new Error('the tab kept opening outside the anchored window');
          err.code = 4;
          throw err;
        }
        route = 'activate';
        warnings.push('no tab-numbering extension: the anchored window was brought to the front to open the tab');
      }
    }
  }
  let error = null;
  try {
    error = (await d.navigate(id, url))?.errorText ?? null;
  } catch (err) {
    error = err.message;
  }
  if (error) {
    // A tab left on Chrome's error page has no [N] and only gets in the way: close it, report the error.
    await d.close(id).catch(() => {});
    return { target_id: null, tab: null, url, route, error, closed: true, warnings };
  }
  // about:blank gets no [N] (the extension numbers pages, not blank tabs): nothing to wait for.
  if (url === 'about:blank') return { target_id: id, tab: null, url, route, error: null, closed: false, warnings };
  // The [N] reaches the title once the page has loaded; wait for it, so that list_pages shows it.
  const seen = await d.tabNumberOf(id, 10000);
  tab = seen ?? tab;
  if (seen == null) warnings.push('the title has no [N] yet (slow page) — find the tab in list_pages by its URL, or list this window again');
  return { target_id: id, tab, url, route, error: null, closed: false, warnings };
}

/**
 * Close tabs of the window, given by [N] or target id. Tabs outside the window and the anchor are
 * never closed — they come back in `refused` with the reason.
 */
export async function closeTabs(d, win, { tabs = [], targets = [] }) {
  const inside = await windowTabs(d, win);
  const closed = [];
  const refused = [];
  const wanted = [...tabs.map((n) => ({ key: `[${n}]`, match: (t) => t.tab === n })),
    ...targets.map((id) => ({ key: id, match: (t) => t.target_id === id }))];
  for (const w of wanted) {
    const t = inside.find(w.match);
    if (!t) { refused.push({ key: w.key, reason: `not a tab of the window of anchor ${win.anchor.id} (N is the [N] at the start of the tab title, not a pageId)` }); continue; }
    if (t.anchor) { refused.push({ key: w.key, reason: 'that is the anchor — the session closes it with `close`' }); continue; }
    await d.close(t.target_id);
    closed.push({ key: w.key, url: t.url });
  }
  return { closed, refused };
}

/**
 * Close the window: every tab in it except `keep` ([N]s), the anchor last. When something is
 * kept, the anchor stays too, so the window can still be found (and closed later). `ifEmpty`:
 * close it only when nothing but the anchor is in it; otherwise close nothing and say what is
 * there (`left`). An isolated window's tabs are those of its browser context (tabs a page opened
 * by itself included); the user's own windows are never touched.
 */
export async function closeWindow(d, win, { keep = [], ifEmpty = false } = {}) {
  const inside = await windowTabs(d, win);
  if (ifEmpty) {
    const left = inside.filter((t) => !t.anchor).map((t) => ({ tab: t.tab, url: t.url, title: t.title }));
    if (left.length) return { closed: [], kept: [], missing: [], left, anchor_closed: false };
    await d.close(win.anchor.target_id);
    return { closed: [], kept: [], missing: [], left: [], anchor_closed: true };
  }
  const kept = inside.filter((t) => !t.anchor && keep.includes(t.tab));
  const missing = keep.filter((n) => !kept.some((t) => t.tab === n));
  const closed = [];
  for (const t of inside.filter((x) => !x.anchor && !kept.includes(x))) {
    await d.close(t.target_id).catch(() => {});
    closed.push({ tab: t.tab, url: t.url });
  }
  let anchorClosed = false;
  if (!kept.length) { await d.close(win.anchor.target_id); anchorClosed = true; }
  return { closed, kept: kept.map((t) => ({ tab: t.tab, url: t.url, title: t.title })), missing, anchor_closed: anchorClosed };
}

// ---------------------------------------------------------------- the real browser

function lockDir() {
  return process.env.CS_STATE_DIR ?? join(process.env.XDG_RUNTIME_DIR || join(homedir(), '.cache'), 'chrome-shared');
}

/** A lock between processes around "find the window, and open it when there is none". */
export async function takeLock(name, { dir = lockDir(), staleMs = 30000, waitMs = 15000 } = {}) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.lock`);
  const until = Date.now() + waitMs;
  for (;;) {
    try { mkdirSync(path); break; } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try { if (Date.now() - statSync(path).mtimeMs > staleMs) { rmdirSync(path); continue; } } catch { continue; }
      if (Date.now() > until) throw new Error(`another process holds ${path}`);
      await sleep(100);
    }
  }
  return async () => { try { rmdirSync(path); } catch { /* gone */ } };
}

const EXT_CREATE = (windowId, url) => `(async () => {
  const t = await chrome.tabs.create({ windowId: ${JSON.stringify(windowId)}, url: ${JSON.stringify(url)}, active: false });
  for (let i = 0; i < 30; i++) {
    const { tabs = {} } = await chrome.storage.session.get('tabs');
    if (tabs[t.id] !== undefined) return { tab_id: t.id, window_id: t.windowId, n: tabs[t.id] };
    await new Promise((r) => setTimeout(r, 100));
  }
  return { tab_id: t.id, window_id: t.windowId, n: null };
})()`;

/** A driver over the browser endpoint of the shared Chrome. Call release() when done. */
export async function cdpDriver(port) {
  const { webSocketDebuggerUrl } = await browserVersion(port);
  if (!webSocketDebuggerUrl) throw new Error('no browser endpoint in /json/version');
  const b = await connect(webSocketDebuggerUrl);
  let extId;          // undefined — not looked up yet; null — not there
  let extPage = null; // {targetId, conn} — the extension's own page in a hidden target
  const d = {
    async targets() {
      const { targetInfos } = await b.send('Target.getTargets');
      return targetInfos.map((t) => ({ target_id: t.targetId, type: t.type, url: t.url, title: t.title, context_id: t.browserContextId ?? null }));
    },
    async windowOf(targetId) { return (await b.send('Browser.getWindowForTarget', { targetId })).windowId; },
    async create(params) { return (await b.send('Target.createTarget', params)).targetId; },
    async close(targetId) { await b.send('Target.closeTarget', { targetId }); },
    async activate(targetId) { if (targetId) await b.send('Target.activateTarget', { targetId }); },
    async createContext() { return (await b.send('Target.createBrowserContext', { disposeOnDetach: false })).browserContextId; },
    /** The browser contexts of their own (not the default one): an anchor in one is isolated. */
    async isolatedContexts() { return (await b.send('Target.getBrowserContexts')).browserContextIds ?? []; },
    async navigate(targetId, url) {
      const page = await connect(`ws://127.0.0.1:${port}/devtools/page/${targetId}`, { timeoutMs: 20000 });
      try { return await page.send('Page.navigate', { url }); } finally { page.close(); }
    },
    async extensionId() {
      if (extId !== undefined) return extId;
      try {
        const { extensions = [] } = await b.send('Extensions.getExtensions', {}, 5000);
        extId = extensions.find((e) => EXTENSION_NAME.test(e.name ?? '') && e.enabled !== false)?.id ?? null;
      } catch { extId = null; }
      return extId;
    },
    async extCreate(windowId, url) {
      const id = await d.extensionId();
      if (!id) return null;
      if (!extPage) {
        const targetId = await d.create({ url: `chrome-extension://${id}/manifest.json`, hidden: true });
        try {
          const conn = await connect(`ws://127.0.0.1:${port}/devtools/page/${targetId}`, { timeoutMs: 10000 });
          extPage = { targetId, conn };
        } catch (err) { await d.close(targetId).catch(() => {}); throw err; }
        let ready = false;
        for (let i = 0; i < 30 && !ready; i++) {
          ready = await extPage.conn.evaluate("typeof chrome !== 'undefined' && !!chrome.tabs").catch(() => false);
          if (!ready) await sleep(100);
        }
        if (!ready) throw new Error('the extension page has no tabs API');
      }
      return extPage.conn.evaluate(EXT_CREATE(windowId, url));
    },
    async tabNumberOf(targetId, timeoutMs = 10000) {
      const until = Date.now() + timeoutMs;
      for (;;) {
        const info = (await b.send('Target.getTargetInfo', { targetId }).catch(() => null))?.targetInfo;
        const n = tabNumber(info?.title);
        if (n != null || Date.now() > until) return n;
        await sleep(300);
      }
    },
    /** Evaluate `expression` (may return a promise) in a page target; returns its value. */
    async evaluateIn(targetId, expression) {
      const page = await connect(`ws://127.0.0.1:${port}/devtools/page/${targetId}`, { timeoutMs: 20000 });
      try { return await page.evaluate(expression); } finally { page.close(); }
    },
    /** Evaluate `expression` in a hidden about:blank target (no window, no tab), closed afterwards. */
    async drawHidden(expression) {
      const targetId = await d.create({ url: 'about:blank', hidden: true });
      try { return await d.evaluateIn(targetId, expression); } finally { await d.close(targetId).catch(() => {}); }
    },
    /** The PID of the browser process (the one that owns the X11 windows); null when unknown. */
    async browserPid() {
      const { processInfo = [] } = await b.send('SystemInfo.getProcessInfo', {}, 5000);
      return processInfo.find((p) => p.type === 'browser')?.id ?? null;
    },
    async sleep(ms) { await sleep(ms); },
    async lock() { return takeLock(`window-${port}`); },
    async release() {
      if (extPage) { extPage.conn.close(); await d.close(extPage.targetId).catch(() => {}); extPage = null; }
      b.close();
    },
  };
  return d;
}
