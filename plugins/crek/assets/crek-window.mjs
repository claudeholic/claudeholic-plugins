#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
/**
 * crek-window — CREK's two working windows in the chrome-shared browser, and tabs put into them
 * in the background, without taking the focus from whatever the user is doing.
 *
 *   node crek-window.mjs work [--url U]... [--file F]...       # the work window (+ tabs in it)
 *   node crek-window.mjs scan --name crek-scan-YYYYMMDD-HHMM [--url U]...   # a scan's window
 *   node crek-window.mjs close-scan --name crek-scan-…         # every tab of the scan, anchor last
 *   node crek-window.mjs close-work                            # the work window, when it is empty
 *   node crek-window.mjs status
 *
 * The windows (the presentation window of a batch is crek-batch-tabs.mjs's, never this script's):
 *
 *   - The WORK window — one per browser, in the shared logged-in profile (the profile whose tabs
 *     carry the `[N]` title prefix): every application form, the login boards of a scan, CV
 *     previews, the scripts' own tabs. Its first tab is assets/crek-work-anchor.html, which holds
 *     the window open and is how the window is found again — by that URL, never by a stored window
 *     id. Opened with Target.createTarget {newWindow: true, focus: false}: it appears behind the
 *     window the user works in.
 *   - A SCAN window — one per scan, in an isolated browser context of its own (cookie consent
 *     clicked on a board does not go into the chrome-shared profile). Its first tab is
 *     assets/crek-anchor.html?scan=<name>, the same way in the background (focus: false); later
 *     tabs are created in that context in the background, so they join that window.
 *
 * Why a script and not the browser tools' `new_page`: Chrome puts a new tab of a profile into the
 * window the user used last (often the batch the user is looking at), and the first tab of a new
 * isolated context opens a new window that takes the focus. The CDP Target.createTarget has no
 * window parameter, so a tab goes into the work window through the chrome-shared extension that
 * numbers the tabs: its own page (the extension's manifest.json, opened as a hidden target — no
 * window, no tab) calls chrome.tabs.create({windowId, active: false}). The tab opens as the browser
 * tools open one — about:blank, then navigated to the URL. Without the extension the script falls
 * back to the old way: a background tab, and when it lands elsewhere, the work window brought
 * forward (this takes the focus; the output says so) and the tab opened once more.
 *
 * The tools then reach a tab by its `[N]` (or its URL) in `list_pages` and pass that `pageId` to
 * every call. Nothing here reads a page's content, and nothing touches a tab it did not open, except
 * that close-scan closes the tabs of the scan's own context. Browser contexts are never disposed
 * (Target.disposeBrowserContext together with closing the context's window brought Chrome down) —
 * a scan's context is left empty once its tabs are closed and goes with the next browser restart.
 *
 * Port: --port, else env CS_CHROME_PORT, 9226 (chrome-shared's Chrome), 9227 (its lazy proxy,
 * which starts the browser). Never 9222 — that can be the user's everyday browser.
 * Output: one line per tab `[N] | url` (or --json). Exit: 0 — done; 1 — no browser; 2 — usage;
 * 3 — a tab could not be put into its window (nothing of it left open). Requires Node >= 22.
 */
import { mkdirSync, rmdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findPort, browserVersion, connect, navigableUrl, sleep } from './crek-cdp.mjs';

export const WORK_ANCHOR = 'crek-work-anchor.html';
export const SCAN_ANCHOR = 'crek-anchor.html';
const ASSETS = new URL('.', import.meta.url);
export const CHROME_SHARED_PORTS = [process.env.CS_CHROME_PORT, 9226, 9227].filter(Boolean).map(Number);
const EXTENSION_NAME = /^Tab Numbers/;

// ---------------------------------------------------------------- pure helpers (tested)

/** The [N] the chrome-shared extension puts in front of a tab title; null when there is none. */
export function tabNumber(title) {
  const m = /^\[(\d+)\] /.exec(String(title ?? ''));
  return m ? Number(m[1]) : null;
}

/** A scan name is the scan's own (crek-scan-YYYYMMDD-HHMM): letters, digits, - and _. */
export function validScanName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{2,79}$/.test(name);
}

/** The anchor URL of a window: the work window, or the scan `name`. */
export function anchorUrl(kind, name, assets = ASSETS) {
  if (kind === 'work') return new URL(WORK_ANCHOR, assets).href;
  const u = new URL(SCAN_ANCHOR, assets);
  u.searchParams.set('scan', name);
  return u.href;
}

function fileName(url) {
  try { const u = new URL(url); return u.protocol === 'file:' ? u.pathname.split('/').pop() : null; } catch { return null; }
}

/** Is `t` (a target as {type, url}) the work window's anchor? Matched by file name: the plugin's
 *  path changes with every version, the anchor of an older one still counts. */
export function isWorkAnchor(t) {
  return t?.type === 'page' && fileName(t.url) === WORK_ANCHOR;
}

/** Is `t` the anchor of the scan `name`? */
export function isScanAnchor(t, name) {
  if (t?.type !== 'page' || fileName(t.url) !== SCAN_ANCHOR) return false;
  try { return new URL(t.url).searchParams.get('scan') === name; } catch { return false; }
}

/** A URL a tab may be opened on: http(s), or file: for a local file (a CV preview). */
export function openableUrl(raw) {
  const s = String(raw ?? '').trim();
  if (/^file:/i.test(s)) {
    const u = new URL(s);
    return u.href;
  }
  return navigableUrl(s);
}

/** A marker the new tab is opened on, so that its target can be found again. */
export function marker(random = Math.random) {
  return `about:blank#crek-${Date.now().toString(36)}-${Math.floor(random() * 1e9).toString(36)}`;
}

// ---------------------------------------------------------------- the windows (driver-based, tested)
//
// `d` is the browser driver (cdpDriver below, a fake in the tests): targets, windowOf, create,
// close, activate, navigate, createContext, extCreate (null when the extension is not there),
// tabNumberOf, sleep, lock.

/** The work window: found by its anchor, opened behind the user's window when there is none. */
export async function ensureWork(d, { anchor = anchorUrl('work') } = {}) {
  const warnings = [];
  const find = async () => (await d.targets()).filter(isWorkAnchor);
  let found = await find();
  let created = false;
  if (!found.length) {
    const release = await d.lock();
    try {
      found = await find();
      if (!found.length) {
        await d.create({ url: anchor, newWindow: true, focus: false });
        created = true;
        for (let i = 0; i < 20 && !found.length; i++) { found = await find(); if (!found.length) await d.sleep(150); }
      }
    } finally { await release(); }
  }
  if (!found.length) throw new Error('the work window did not open');
  if (found.length > 1) warnings.push(`${found.length} work windows are open; using the first (close the others' anchors when they are empty)`);
  const a = found[0];
  return { anchor: a, window_id: await d.windowOf(a.target_id), created, warnings };
}

/** A scan's window: found by its anchor, or a new isolated context with the anchor, in the background. */
export async function ensureScan(d, name, { anchor = anchorUrl('scan', name) } = {}) {
  if (!validScanName(name)) throw new Error(`not a scan name: ${name}`);
  const find = async () => (await d.targets()).find((t) => isScanAnchor(t, name)) ?? null;
  let a = await find();
  let created = false;
  if (!a) {
    const release = await d.lock();
    try {
      a = await find();
      if (!a) {
        const context = await d.createContext();
        await d.create({ url: anchor, browserContextId: context, newWindow: true, focus: false });
        created = true;
        for (let i = 0; i < 20 && !a; i++) { a = await find(); if (!a) await d.sleep(150); }
      }
    } finally { await release(); }
  }
  if (!a) throw new Error(`the window of scan ${name} did not open`);
  return { anchor: a, context_id: a.context_id, window_id: await d.windowOf(a.target_id), created, warnings: [] };
}

async function findByUrl(d, url, tries = 20) {
  for (let i = 0; i < tries; i++) {
    const t = (await d.targets()).find((x) => x.type === 'page' && x.url === url);
    if (t) return t;
    await d.sleep(100);
  }
  return null;
}

/**
 * A background tab in the window `windowId` through the chrome-shared extension, navigated to `url`
 * (none: left on about:blank). Returns {target_id, tab} — `tab` the [N] when the extension said it —
 * or null when the extension is not there or its tab cannot be found again (`warnings` says why).
 */
export async function extOpenIn(d, windowId, url, warnings = []) {
  const mark = marker();
  const ext = await d.extCreate?.(windowId, mark).catch((err) => { warnings.push(`extension: ${err.message}`); return null; });
  if (!ext) return null;
  const target = await findByUrl(d, mark);
  if (!target) { warnings.push('the extension opened a tab the script could not find again'); return null; }
  if (url && url !== 'about:blank') {
    try { await d.navigate(target.target_id, url); } catch (err) { await d.close(target.target_id).catch(() => {}); throw err; }
  }
  return { target_id: target.target_id, tab: ext.n ?? null };
}

/**
 * One tab in the work window, in the background, on `url` (none: about:blank). Returns
 * {target_id, tab, url, window_id, route, warnings}; route `extension` (exact, no focus change),
 * `background` (Chrome happened to put it there) or `activate` (the work window was brought forward).
 */
export async function openInWork(d, url, { work } = {}) {
  work ??= await ensureWork(d);
  const warnings = [...work.warnings];
  let route = null;
  let tab = null;
  let target = await extOpenIn(d, work.window_id, url, warnings);
  if (target) { route = 'extension'; tab = target.tab; }
  else {
    const mark = marker();
    let id = await d.create({ url: mark, background: true });
    if ((await d.windowOf(id)) === work.window_id) route = 'background';
    else {
      await d.close(id);
      await d.activate(work.anchor.target_id);
      id = await d.create({ url: mark, background: true });
      if ((await d.windowOf(id)) !== work.window_id) {
        await d.close(id);
        const err = new Error('the tab kept opening outside the work window');
        err.code = 3;
        throw err;
      }
      route = 'activate';
      warnings.push('no tab-numbering extension of chrome-shared: the work window was brought to the front to open the tab');
    }
    target = { target_id: id };
    if (url && url !== 'about:blank') {
      try { await d.navigate(id, url); } catch (err) { await d.close(id).catch(() => {}); throw err; }
    }
  }
  tab ??= url && url !== 'about:blank' ? await d.tabNumberOf(target.target_id) : null;
  return { target_id: target.target_id, tab, url: url ?? 'about:blank', window_id: work.window_id, route, warnings };
}

/** One tab in the window of scan `name`, in the background. */
export async function openInScan(d, name, url, { scan } = {}) {
  scan ??= await ensureScan(d, name);
  const warnings = [];
  const id = await d.create({ url, browserContextId: scan.context_id, background: true });
  const w = await d.windowOf(id);
  if (w !== scan.window_id) warnings.push(`the tab opened in another window of the scan's context (${w}), not next to the anchor`);
  // about:blank gets no [N] from the extension: do not wait for one (the copy script's own tab).
  return { target_id: id, tab: url && url !== 'about:blank' ? await d.tabNumberOf(id) : null, url, window_id: w, route: 'context', warnings };
}

/** Close every tab of the scan's context, the anchor last. The context itself stays (never disposed). */
export async function closeScan(d, name) {
  const all = await d.targets();
  const anchor = all.find((t) => isScanAnchor(t, name));
  if (!anchor) return { closed: 0, anchor: false };
  // Only a context of its own: never the chrome-shared profile's default context, whatever the anchor's URL says.
  if (!anchor.context_id || !(await d.isolatedContexts()).includes(anchor.context_id)) {
    throw new Error(`the anchor of scan ${name} is not in an isolated context — close its tabs by hand`);
  }
  const mine = all.filter((t) => t.type === 'page' && t.context_id && t.context_id === anchor.context_id && t.target_id !== anchor.target_id);
  for (const t of mine) await d.close(t.target_id).catch(() => {});
  await d.close(anchor.target_id);
  return { closed: mine.length + 1, anchor: true };
}

/** Close the work window when nothing but its anchor is left in it; otherwise say what is there. */
export async function closeWork(d) {
  const all = await d.targets();
  const anchors = all.filter(isWorkAnchor);
  if (!anchors.length) return { closed: false, left: [] };
  const out = { closed: false, left: [] };
  for (const a of anchors) {
    const w = await d.windowOf(a.target_id);
    const left = [];
    for (const t of all.filter((x) => x.type === 'page' && x.target_id !== a.target_id)) {
      if ((await d.windowOf(t.target_id).catch(() => null)) === w) left.push({ tab: tabNumber(t.title), title: t.title, url: t.url });
    }
    if (left.length) out.left.push(...left);
    else { await d.close(a.target_id); out.closed = true; }
  }
  return out;
}

/** The work window and the scan windows, with their tab counts. */
export async function status(d) {
  const all = await d.targets();
  const pages = all.filter((t) => t.type === 'page');
  const windowCount = async (anchor) => {
    const w = await d.windowOf(anchor.target_id).catch(() => null);
    let n = 0;
    for (const t of pages) if ((await d.windowOf(t.target_id).catch(() => null)) === w) n++;
    return { window_id: w, tabs: n };
  };
  const work = [];
  for (const a of pages.filter(isWorkAnchor)) work.push({ anchor_tab: tabNumber(a.title), ...(await windowCount(a)) });
  const scans = [];
  for (const a of pages.filter((t) => fileName(t.url) === SCAN_ANCHOR && /[?&]scan=/.test(t.url))) {
    let name = null;
    try { name = new URL(a.url).searchParams.get('scan'); } catch { /* not ours */ }
    scans.push({ name, ...(await windowCount(a)) });
  }
  return { work, scans, extension: d.extensionId ? await d.extensionId() : null };
}

// ---------------------------------------------------------------- the real browser

function lockDir() {
  return process.env.CREK_STATE_DIR ?? join(process.env.XDG_RUNTIME_DIR || join(homedir(), '.cache'), 'crek');
}

/** A lock between sessions around "find the window, and open it when there is none". */
export async function takeLock(name, { dir = lockDir(), staleMs = 30000, waitMs = 15000 } = {}) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.lock`);
  const until = Date.now() + waitMs;
  for (;;) {
    try { mkdirSync(path); break; } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try { if (Date.now() - statSync(path).mtimeMs > staleMs) { rmdirSync(path); continue; } } catch { continue; }
      if (Date.now() > until) throw new Error(`another CREK session holds ${path}`);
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

/** A driver over the browser endpoint of a CDP port. Call release() when done. */
export async function cdpDriver(port) {
  const { webSocketDebuggerUrl } = await browserVersion(port);
  if (!webSocketDebuggerUrl) throw new Error('no browser endpoint in /json/version');
  const b = await connect(webSocketDebuggerUrl);
  let extId;          // undefined — not looked up yet; null — not there
  let extPage = null; // {targetId, conn} — the extension's own page in a hidden target
  const d = {
    browser: b,
    port,
    async targets() {
      const { targetInfos } = await b.send('Target.getTargets');
      return targetInfos.map((t) => ({ target_id: t.targetId, type: t.type, url: t.url, title: t.title, context_id: t.browserContextId ?? null }));
    },
    async windowOf(targetId) { return (await b.send('Browser.getWindowForTarget', { targetId })).windowId; },
    async create(params) { return (await b.send('Target.createTarget', params)).targetId; },
    async close(targetId) { await b.send('Target.closeTarget', { targetId }); },
    async activate(targetId) { if (targetId) await b.send('Target.activateTarget', { targetId }); },
    async isolatedContexts() { return (await b.send('Target.getBrowserContexts')).browserContextIds ?? []; },
    // A context of CREK's own that outlives this connection; it is never disposed.
    async createContext() { return (await b.send('Target.createBrowserContext', { disposeOnDetach: false })).browserContextId; },
    async navigate(targetId, url) {
      const page = await connect(`ws://127.0.0.1:${port}/devtools/page/${targetId}`, { timeoutMs: 10000 });
      try { await page.send('Page.navigate', { url }); } finally { page.close(); }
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
    async tabNumberOf(targetId, timeoutMs = 8000) {
      const until = Date.now() + timeoutMs;
      for (;;) {
        const info = (await b.send('Target.getTargetInfo', { targetId }).catch(() => null))?.targetInfo;
        const n = tabNumber(info?.title);
        if (n != null || Date.now() > until) return n;
        await sleep(300);
      }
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

/** The first chrome-shared port that answers (never 9222). */
export async function findChromeSharedPort(port) {
  for (const p of port ? [port] : CHROME_SHARED_PORTS) {
    const r = await findPort(p);
    if (r) return r.port;
  }
  return null;
}

/**
 * For the other scripts (html-to-pdf, crek-closed-check, crek-dedupe-check): one tab of their own in
 * the work window, in the background — {id, webSocketDebuggerUrl, tab, route, warnings}. Close it
 * with closeTab(port, id) from crek-cdp.mjs.
 */
export async function openWorkTab(port, url = 'about:blank') {
  const d = await cdpDriver(port);
  try {
    const r = await openInWork(d, url === 'about:blank' ? null : url);
    return { id: r.target_id, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${r.target_id}`, tab: r.tab, route: r.route, warnings: r.warnings };
  } finally {
    await d.release();
  }
}

// ---------------------------------------------------------------- CLI

function usage(msg) {
  if (msg) console.error(`error: ${msg}`);
  console.error(`usage: node crek-window.mjs work [--url U]... [--file PATH]... [options]
       node crek-window.mjs scan --name crek-scan-YYYYMMDD-HHMM [--url U]... [options]
       node crek-window.mjs close-scan --name crek-scan-YYYYMMDD-HHMM [options]
       node crek-window.mjs close-work [options]
       node crek-window.mjs status [options]

  work          the work window (forms, login boards, CV previews): opened behind the user's window
                when there is none; every --url / --file becomes a background tab in it
  scan          the window of one scan, in an isolated context of its own, opened the same way;
                every --url becomes a background tab in it
  close-scan    close every tab of that scan's context, the anchor last
  close-work    close the work window when nothing but its anchor is left in it
  --url U       an http(s) address (repeatable)
  --file PATH   a local file, e.g. a CV PDF to show the user (work only, repeatable)
  --port <n>    the debugging port (default: env CS_CHROME_PORT, 9226, 9227 — never 9222)
  --json        machine-readable output`);
  process.exit(2);
}

async function main(argv) {
  const [cmd, ...args] = argv;
  if (cmd === '-h' || cmd === '--help') usage();
  const CMDS = ['work', 'scan', 'close-scan', 'close-work', 'status'];
  if (!CMDS.includes(cmd)) usage(cmd ? `unknown command ${cmd}` : `give a command: ${CMDS.join(', ')}`);
  const opt = { urls: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--url') opt.urls.push(args[++i]);
    else if (a === '--file') opt.urls.push(pathToFileURL(resolve(String(args[++i] ?? ''))).href);
    else if (a === '--name') opt.name = args[++i];
    else if (a === '--port') opt.port = Number(args[++i]);
    else if (a === '--json') opt.json = true;
    else if (a === '-h' || a === '--help') usage();
    else usage(`unknown option ${a}`);
  }
  if (opt.port !== undefined && !Number.isInteger(opt.port)) usage('--port takes a port number');
  if ((cmd === 'scan' || cmd === 'close-scan') && !validScanName(opt.name)) usage(`${cmd} needs --name <the scan's name, e.g. crek-scan-20261117-0930>`);
  if (cmd !== 'work' && cmd !== 'scan' && opt.urls.length) usage(`${cmd} takes no --url`);
  try { opt.urls = opt.urls.map((u) => (cmd === 'scan' ? navigableUrl(u) : openableUrl(u))); } catch (err) { usage(err.message); }

  const port = await findChromeSharedPort(opt.port);
  if (!port) {
    console.error(`error: no chrome-shared browser answered (tried ${(opt.port ? [opt.port] : CHROME_SHARED_PORTS).join(', ')}). `
      + 'Is the chrome-shared plugin installed? Its browser starts on the first call of its tools.');
    return 1;
  }
  const d = await cdpDriver(port);
  const print = (obj, lines) => { if (opt.json) console.log(JSON.stringify(obj, null, 1)); else for (const l of lines) console.log(l); };
  try {
    if (cmd === 'status') {
      const s = await status(d);
      print(s, [
        ...(s.work.length ? s.work.map((w) => `work window ${w.window_id}: ${w.tabs} tab(s), anchor [${w.anchor_tab ?? '-'}]`) : ['work window: not open']),
        ...s.scans.map((x) => `scan ${x.name}: window ${x.window_id}, ${x.tabs} tab(s)`),
        `tabs into a chosen window: ${s.extension ? `yes (chrome-shared extension ${s.extension})` : 'no — the extension is not there; tabs open by bringing the window forward'}`,
      ]);
      return 0;
    }
    if (cmd === 'close-scan') {
      const r = await closeScan(d, opt.name);
      print(r, [r.anchor ? `closed ${r.closed} tab(s) of scan ${opt.name}, the anchor last` : `no window of scan ${opt.name} is open`]);
      return 0;
    }
    if (cmd === 'close-work') {
      const r = await closeWork(d);
      print(r, [r.closed ? 'closed the work window (nothing else was in it)' : r.left.length
        ? `kept the work window — still open in it: ${r.left.map((x) => (x.tab != null ? `[${x.tab}]` : x.url)).join(' ')}`
        : 'no work window is open']);
      return 0;
    }
    const tabs = [];
    const warnings = [];
    let win;
    try {
      if (cmd === 'work') {
        win = await ensureWork(d);
        for (const u of opt.urls) tabs.push(await openInWork(d, u, { work: win }));
      } else {
        win = await ensureScan(d, opt.name);
        for (const u of opt.urls) tabs.push(await openInScan(d, opt.name, u, { scan: win }));
      }
    } catch (err) {
      console.error(`error: ${err.message}`);
      return err.code === 3 ? 3 : 1;
    }
    warnings.push(...win.warnings);
    for (const t of tabs) for (const w of t.warnings) if (!warnings.includes(w)) warnings.push(w);
    const head = `${cmd === 'work' ? 'work window' : `scan ${opt.name}`}: window ${win.window_id}${win.created ? ' (opened now, in the background)' : ''}, anchor [${tabNumber(win.anchor.title) ?? '-'}]`;
    print({ window_id: win.window_id, created: win.created, anchor_target_id: win.anchor.target_id,
      tabs: tabs.map(({ warnings: _, ...t }) => t), warnings },
    [head, ...tabs.map((t) => `${t.tab != null ? `[${t.tab}]` : '-'} | ${t.url}`), ...warnings.map((w) => `warning: ${w}`)]);
    return 0;
  } finally {
    await d.release();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main(process.argv.slice(2)));
}
