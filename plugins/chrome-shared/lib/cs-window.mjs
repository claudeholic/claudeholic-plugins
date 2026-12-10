// SPDX-License-Identifier: GPL-3.0-only
/**
 * cs-window — anchored windows in the shared Chrome: one window per Claude session (by default),
 * shared by the session and all of its agents, found again by its anchor tab.
 *
 * The ANCHOR is the first tab of the window: assets/chrome-shared-anchor.html with the window's
 * identity in the query string — the anchor id, the mode (shared / isolated), the role (main: the
 * session's default window; extra: another window the session asked for), the session's id, PID,
 * name and working directory, and when it was opened. The page shows these to the user, so anyone
 * looking at the window can tell which session opened it.
 *
 * A window is found by its anchor's URL among the browser's targets — never by a stored window id,
 * a pageId of the MCP engine or the name of an `isolatedContext`. That is what keeps it working
 * when the engine restarts after idling (the engine forgets its isolatedContext names; the anchor
 * tab stays in Chrome) and across processes (each script call, the session and every agent, finds
 * it the same way).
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

// ---------------------------------------------------------------- pure helpers

/** The [N] the plugin's extension puts in front of a tab title; null when there is none. */
export function tabNumber(title) {
  // "[N] title", or just "[N]" for a page without a title of its own.
  const m = /^\[(\d+)\](?: |$)/.exec(String(title ?? '').trimEnd());
  return m ? Number(m[1]) : null;
}

/** An anchor id: `<8 characters of the session id>-<n>`, or any short name of letters, digits, - and _. */
export function validAnchorId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/.test(id);
}

/** The anchor page's URL for a window. */
export function anchorUrl({ id, mode, role, session, opened = new Date().toISOString() }, assets = ASSETS) {
  const u = new URL(ANCHOR_FILE, assets);
  const q = u.searchParams;
  q.set('anchor', id);
  q.set('mode', mode);
  q.set('role', role);
  q.set('session', session.id ?? '');
  if (session.pid) q.set('pid', String(session.pid));
  if (session.name) q.set('name', session.name);
  if (session.cwd) q.set('cwd', session.cwd);
  q.set('opened', opened);
  return u.href;
}

function fileName(url) {
  try { const u = new URL(url); return u.protocol === 'file:' ? u.pathname.split('/').pop() : null; } catch { return null; }
}

/**
 * The window identity a target carries when it is an anchor tab; null otherwise. Matched by the
 * file name, not the path: the plugin's path changes with every version, an older anchor still counts.
 */
export function parseAnchor(t) {
  if (t?.type !== 'page' || fileName(t.url) !== ANCHOR_FILE) return null;
  let q;
  try { q = new URL(t.url).searchParams; } catch { return null; }
  const id = q.get('anchor');
  if (!validAnchorId(id)) return null;
  return {
    id,
    mode: q.get('mode') === 'isolated' ? 'isolated' : 'shared',
    role: q.get('role') === 'main' ? 'main' : 'extra',
    session: q.get('session') || null,
    pid: q.get('pid') ? Number(q.get('pid')) : null,
    name: q.get('name') || null,
    cwd: q.get('cwd') || null,
    opened: q.get('opened') || null,
    target_id: t.target_id,
    context_id: t.context_id ?? null,
    tab: tabNumber(t.title),
  };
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

// ---------------------------------------------------------------- windows (driver-based)

/** Every anchor in the browser. */
export async function anchors(d) {
  return (await d.targets()).map(parseAnchor).filter(Boolean);
}

/** The window of anchor `id`: {anchor, window_id, warnings}; null when no such anchor is open. */
export async function findWindow(d, id) {
  const found = (await anchors(d)).filter((a) => a.id === id);
  if (!found.length) return null;
  const warnings = found.length > 1 ? [`${found.length} anchors with the id ${id} are open; using the first`] : [];
  const a = found[0];
  return { anchor: a, window_id: await d.windowOf(a.target_id), warnings };
}

async function createWindow(d, { id, mode, role, session }) {
  const url = anchorUrl({ id, mode, role, session });
  if (mode === 'isolated') {
    const context = await d.createContext();
    await d.create({ url, browserContextId: context, newWindow: true, focus: false });
  } else {
    await d.create({ url, newWindow: true, focus: false });
  }
  for (let i = 0; i < 30; i++) {
    const w = await findWindow(d, id);
    if (w) return w;
    await d.sleep(150);
  }
  throw new Error(`the window of anchor ${id} did not open`);
}

/**
 * The session's window. Without `extra`: the session's main window — the one already open, or a
 * new one in `mode`. With `extra`: always a new window in `mode`, with an anchor of its own.
 * Returns {anchor, window_id, created, warnings}.
 */
export async function openWindow(d, session, { mode = 'shared', extra = false, short }) {
  const mine = async () => (await anchors(d)).filter((a) => a.session === session.id);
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
    const id = nextAnchorId(short, await anchors(d));
    const w = await createWindow(d, { id, mode, role: extra ? 'extra' : 'main', session });
    w.anchor.tab ??= await d.tabNumberOf(w.anchor.target_id, 3000);
    return { ...w, created: true };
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
 * One new tab in the window, in the background, navigated to `url`. Returns
 * {target_id, tab, url, route, error, closed, warnings}: route `extension` (shared mode, exact),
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
 * kept, the anchor stays too, so the window can still be found (and closed later).
 */
export async function closeWindow(d, win, { keep = [] } = {}) {
  const inside = await windowTabs(d, win);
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
