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
 * Since CREK 1.14 the windows are ORDERED from chrome-shared (>= 1.9.0), which is the one place
 * that opens windows with an anchor: `chrome-shared-window open --owner crek …`. CREK no longer
 * opens windows or anchor pages of its own; this script only says which window it wants and
 * prints what chrome-shared answers. The windows (the presentation window of a batch is
 * crek-batch-tabs.mjs's, never this script's, and has no anchor):
 *
 *   - The WORK window — `--owner crek --role work --scope browser --shared`, anchor id `crek-work`:
 *     one for the whole browser, shared by every CREK session and agent, in the chrome-shared
 *     profile (the profile whose tabs carry the `[N]` title prefix, with the logins made in it):
 *     every application form, the login boards of a scan, CV previews, the scripts' own tabs.
 *   - A SCAN window — `--owner crek --role scan --name <the scan's name without crek-scan->
 *     --scope browser --isolated`, anchor id `crek-scan-YYYYMMDD-HHMM` (the scan's own name): one
 *     per scan, in an isolated browser context of its own (cookie consent clicked on a board does
 *     not go into the chrome-shared profile).
 *
 * Both open behind the window the user works in (chrome-shared opens every anchored window without
 * the focus), and their first tab is chrome-shared's anchor page, which shows the owner (crek), the
 * purpose and the session that opened the window. The anchor id is fixed, so the session hands its
 * agents the usual line `chrome-shared anchor: <id>`; they open tabs with `chrome-shared-window tab
 * --anchor <id>`, and when the window is gone (closed, a browser restart) this script, run again,
 * opens it anew under the same id. Windows CREK opened itself before 1.14 (crek-work-anchor.html,
 * crek-anchor.html?scan=…) are recognized by chrome-shared as these windows until they are closed.
 *
 * chrome-shared-window is found on PATH (Claude Code puts the bin/ of every enabled plugin there);
 * env CS_WINDOW_BIN overrides it. Its version (the plugin.json next to that bin/) must be >= 1.10.0:
 * otherwise every command stops with what to update and how — there is no fallback (the same check
 * runs in crek-config-check.mjs, which every skill starts with). The port: chrome-shared's own (env CS_CHROME_PORT, default 9226,
 * and its lazy proxy CS_PROXY_PORT, default 9227); --port <n> uses that one port only. Never 9222 —
 * that can be the user's everyday browser.
 *
 * The browser driver below (cdpDriver, extOpenIn) is kept for crek-batch-tabs.mjs (the batch window)
 * and `status`; nothing in this script opens a window itself.
 *
 * Output: one line per tab `[N] | url` (or --json). Exit: 0 — done; 1 — no browser, or chrome-shared
 * missing or too old; 2 — usage; 3 — a tab could not be put into its window (nothing of it left
 * open). Requires Node >= 22.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findPort, browserVersion, connect, navigableUrl, sleep } from './crek-cdp.mjs';

const EXTENSION_NAME = /^Tab Numbers/;
// chrome-shared's own ports. With CS_CHROME_PORT set (a test browser, another setup) only that port
// and CS_PROXY_PORT, if set, are tried — never the default 9226 behind its back.
export const CHROME_SHARED_PORTS = process.env.CS_CHROME_PORT
  ? [process.env.CS_CHROME_PORT, process.env.CS_PROXY_PORT].filter(Boolean).map(Number)
  : [9226, 9227];
export const CS_WINDOW = 'chrome-shared-window';
export const CS_MIN_VERSION = '1.10.0';
// How the user gets it (the plugin's marketplace; crek's plugin.json declares the same dependency).
export const CS_PLUGIN = 'chrome-shared@claudeholic-plugins';
export const WORK_ANCHOR_ID = 'crek-work';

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

/** The scan's window name at chrome-shared: the scan's name without `crek-scan-` (the id adds it back). */
export function scanWindowName(scan) {
  return String(scan).replace(/^crek-scan-/, '');
}

/** The anchor id of a scan's window: `crek-scan-<…>` — for crek-scan-YYYYMMDD-HHMM, the scan's own name. */
export function scanAnchorId(scan) {
  return `crek-scan-${scanWindowName(scan)}`;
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

/** The arguments of a chrome-shared-window URL: --file for a local file, --url otherwise. */
export function urlArgs(urls) {
  return urls.flatMap((u) => (/^file:/i.test(u) ? ['--file', fileURLToPath(u)] : ['--url', u]));
}

/** chrome-shared-window's arguments for opening the work window (and `urls` in it). */
export function workArgs(urls = []) {
  return ['open', '--owner', 'crek', '--role', 'work', '--scope', 'browser', '--shared', ...urlArgs(urls), '--json'];
}

/** chrome-shared-window's arguments for opening the window of `scan` (and `urls` in it). */
export function scanArgs(scan, urls = []) {
  return ['open', '--owner', 'crek', '--role', 'scan', '--name', scanWindowName(scan), '--scope', 'browser', '--isolated', ...urlArgs(urls), '--json'];
}

/** The environment for chrome-shared-window: a port of its own only when it is not chrome-shared's default. */
export function csEnv(port, env = process.env) {
  if (!port || port === 9226 || port === 9227) return { ...env };
  return { ...env, CS_CHROME_PORT: String(port), CS_PROXY_PORT: String(port) };
}

/** chrome-shared-window's path: env CS_WINDOW_BIN, else the first one on PATH; null when there is none. */
export function findCsWindow(env = process.env) {
  if (env.CS_WINDOW_BIN) return env.CS_WINDOW_BIN;
  for (const dir of String(env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const p = join(dir, CS_WINDOW);
    if (existsSync(p)) return p;
  }
  return null;
}

/** -1, 0, 1 for two x.y.z versions (missing parts are 0). */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0) ? -1 : 1;
  return 0;
}

/**
 * The chrome-shared this session has: {bin, version} — `bin` the chrome-shared-window found (null:
 * none), `version` from the plugin.json next to its bin/ (the installed version's own; null when
 * unreadable).
 */
export function chromeSharedVersion(env = process.env) {
  const bin = findCsWindow(env);
  if (!bin) return { bin: null, version: null };
  try {
    const root = dirname(dirname(realpathSync(bin)));
    const v = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')).version;
    return { bin, version: typeof v === 'string' ? v : null };
  } catch { return { bin, version: null }; }
}

/**
 * Why CREK cannot work with this chrome-shared — one sentence with what to do — or null when it can.
 * CREK >= 1.14 needs chrome-shared >= 1.9.0: CREK's windows are ordered from it, and there is no
 * fallback.
 */
export function chromeSharedProblem({ bin, version }) {
  const how = `Update it: run \`claude plugin update ${CS_PLUGIN}\` in a terminal (or /plugin → Installed → chrome-shared → Update now), then /reload-plugins or restart Claude Code.`;
  if (!bin) {
    return `chrome-shared is not installed or not enabled in this session (no chrome-shared-window on PATH) — CREK needs chrome-shared >= ${CS_MIN_VERSION}. `
      + `Install it: \`claude plugin install ${CS_PLUGIN}\` (or enable it in /plugin), then /reload-plugins or restart Claude Code.`;
  }
  if (!version) return `the version of chrome-shared (${bin}) cannot be read — CREK needs chrome-shared >= ${CS_MIN_VERSION}. ${how}`;
  if (compareVersions(version, CS_MIN_VERSION) < 0) return `chrome-shared ${version} is too old — CREK needs chrome-shared >= ${CS_MIN_VERSION} (its windows are ordered from chrome-shared). ${how}`;
  return null;
}

// ---------------------------------------------------------------- chrome-shared-window

/** An error of the window order, with the exit code the CLI should give. */
export class WindowError extends Error {
  constructor(message, code = 1) { super(message); this.code = code; }
}

/**
 * Run chrome-shared-window with `args` (which end with --json). Returns {code, json, stderr}; throws
 * WindowError when it is missing or too old (no --owner) — exit 1.
 */
export async function runCs(args, { port = null, env = process.env } = {}) {
  const cs = chromeSharedVersion(env);
  const problem = chromeSharedProblem(cs);
  if (problem) throw new WindowError(problem);
  const { bin } = cs;
  const r = await new Promise((done) => {
    execFile(process.execPath, [bin, ...args], { env: csEnv(port, env), maxBuffer: 16 * 1024 * 1024, timeout: 180000 },
      (err, stdout, stderr) => done({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr: String(stderr ?? '') }));
  });
  if (r.code === 2 && /unknown option --owner|unknown command/.test(r.stderr)) {
    throw new WindowError(`chrome-shared is too old: CREK orders its windows with \`${CS_WINDOW} open --owner\`, which needs chrome-shared >= ${CS_MIN_VERSION}. Update it: \`claude plugin update ${CS_PLUGIN}\`, then /reload-plugins.`);
  }
  let json = null;
  if (r.stdout.trim()) { try { json = JSON.parse(r.stdout); } catch { json = null; } }
  return { code: r.code, json, stderr: r.stderr.trim() };
}

function failure(r, what) {
  const msg = r.stderr.split('\n').map((l) => l.replace(/^chrome-shared-window: /, '')).filter(Boolean).join(' ') || `${CS_WINDOW} exited ${r.code}`;
  return new WindowError(`${what}: ${msg}`, r.code === 4 ? 3 : r.code === 2 ? 1 : r.code || 1);
}

/** Open (or find) a window by its order and put `urls` into it. Returns chrome-shared's answer (`open --json`). */
async function order(args, what, { port } = {}) {
  const r = await runCs(args, { port });
  if (r.code !== 0 || !r.json) throw failure(r, what);
  if (r.stderr) r.json.stderr = r.stderr;
  return r.json;
}

/** The work window (and `urls` — http(s) or file: — as background tabs in it). */
export async function openWork(urls = [], { port } = {}) {
  return order(workArgs(urls), 'the work window', { port });
}

/** The window of `scan` (and `urls` as background tabs in it). */
export async function openScan(scan, urls = [], { port } = {}) {
  if (!validScanName(scan)) throw new WindowError(`not a scan name: ${scan}`, 2);
  return order(scanArgs(scan, urls), `the window of scan ${scan}`, { port });
}

function oneTab(w, what) {
  const t = w.tabs?.[0];
  if (!t || t.error || !t.target_id) throw new WindowError(`${what}: ${t?.error ?? 'no tab opened'}`);
  return t;
}

/**
 * For the other scripts (html-to-pdf, crek-closed-check, crek-dedupe-check, crek-posting-text): one
 * tab of their own in the work window, in the background — {id, webSocketDebuggerUrl, tab, route,
 * warnings}. Close it with closeTab(port, id) from crek-cdp.mjs.
 */
export async function openWorkTab(port, url = 'about:blank') {
  const w = await openWork([url], { port });
  const t = oneTab(w, 'a tab in the work window');
  return { id: t.target_id, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${t.target_id}`, tab: t.tab, route: t.route, warnings: [...(w.warnings ?? []), ...(t.warnings ?? [])] };
}

/** The same in the window of `scan` (crek-posting-text --scan). */
export async function openScanTab(port, scan, url = 'about:blank') {
  const w = await openScan(scan, [url], { port });
  const t = oneTab(w, `a tab in the window of scan ${scan}`);
  return { id: t.target_id, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${t.target_id}`, tab: t.tab, route: t.route, warnings: [...(w.warnings ?? []), ...(t.warnings ?? [])] };
}

/**
 * Close every tab of the scan's window, the anchor last. Only an isolated window: never the
 * chrome-shared profile's, whatever its anchor says. {closed, anchor}.
 */
export async function closeScan(scan, { port } = {}) {
  const id = scanAnchorId(scan);
  const t = await runCs(['tabs', '--anchor', id, '--json'], { port });
  if (t.code === 3) return { closed: 0, anchor: false };
  if (t.code !== 0 || !t.json) throw failure(t, `the window of scan ${scan}`);
  if (t.json.anchor.mode !== 'isolated') throw new WindowError(`the anchor of scan ${scan} is not in an isolated context — close its tabs by hand`);
  const r = await runCs(['close', '--anchor', id, '--json'], { port });
  if (r.code === 3) return { closed: 0, anchor: false };
  if (r.code !== 0 || !r.json) throw failure(r, `closing the window of scan ${scan}`);
  return { closed: r.json.closed.length + (r.json.anchor_closed ? 1 : 0), anchor: r.json.anchor_closed };
}

/** Close the work window when nothing but its anchor is left in it; otherwise say what is there. */
export async function closeWork({ port } = {}) {
  const r = await runCs(['close', '--anchor', WORK_ANCHOR_ID, '--if-empty', '--json'], { port });
  if (r.code === 3) return { closed: false, left: [] };
  if (r.code !== 0 || !r.json) throw failure(r, 'closing the work window');
  return { closed: r.json.anchor_closed, left: r.json.left ?? [] };
}

/** CREK's windows (chrome-shared-window list --all --owner crek). */
export async function crekWindows({ port } = {}) {
  const r = await runCs(['list', '--all', '--owner', 'crek', '--json'], { port });
  if (r.code !== 0 || !Array.isArray(r.json)) throw failure(r, 'the list of windows');
  return r.json;
}

// ---------------------------------------------------------------- the browser driver (crek-batch-tabs, status)

/** A marker the new tab is opened on, so that its target can be found again. */
export function marker(random = Math.random) {
  return `about:blank#crek-${Date.now().toString(36)}-${Math.floor(random() * 1e9).toString(36)}`;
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

// ---------------------------------------------------------------- CLI

function usage(msg) {
  if (msg) console.error(`error: ${msg}`);
  console.error(`usage: node crek-window.mjs work [--url U]... [--file PATH]... [options]
       node crek-window.mjs scan --name crek-scan-YYYYMMDD-HHMM [--url U]... [options]
       node crek-window.mjs close-scan --name crek-scan-YYYYMMDD-HHMM [options]
       node crek-window.mjs close-work [options]
       node crek-window.mjs status [options]

  work          the work window (forms, login boards, CV previews; anchor crek-work), ordered from
                chrome-shared: opened behind the user's window when there is none; every --url /
                --file becomes a background tab in it
  scan          the window of one scan (anchor crek-scan-…), in an isolated context of its own,
                ordered the same way; every --url becomes a background tab in it
  close-scan    close every tab of that scan's window, the anchor last
  close-work    close the work window when nothing but its anchor is left in it
  --url U       an http(s) address (repeatable)
  --file PATH   a local file, e.g. a CV PDF to show the user (work only, repeatable)
  --port <n>    the debugging port (default: chrome-shared's, env CS_CHROME_PORT / CS_PROXY_PORT,
                9226 and 9227 — never 9222)
  --json        machine-readable output (chrome-shared's answer)
Needs chrome-shared >= ${CS_MIN_VERSION} (chrome-shared-window on PATH, or env CS_WINDOW_BIN).`);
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
    else if (a === '--file') {
      if (cmd !== 'work') usage('--file goes with work');
      opt.urls.push(pathToFileURL(resolve(String(args[++i] ?? ''))).href);
    } else if (a === '--name') opt.name = args[++i];
    else if (a === '--port') opt.port = Number(args[++i]);
    else if (a === '--json') opt.json = true;
    else if (a === '-h' || a === '--help') usage();
    else usage(`unknown option ${a}`);
  }
  if (opt.port !== undefined && !Number.isInteger(opt.port)) usage('--port takes a port number');
  if ((cmd === 'scan' || cmd === 'close-scan') && !validScanName(opt.name)) usage(`${cmd} needs --name <the scan's name, e.g. crek-scan-20261117-0930>`);
  if (cmd !== 'work' && cmd !== 'scan' && opt.urls.length) usage(`${cmd} takes no --url`);
  try { opt.urls = opt.urls.map((u) => (cmd === 'scan' ? navigableUrl(u) : openableUrl(u))); } catch (err) { usage(err.message); }

  const print = (obj, lines) => { if (opt.json) console.log(JSON.stringify(obj, null, 1)); else for (const l of lines) console.log(l); };
  const port = opt.port ?? null;
  try {
    if (cmd === 'status') {
      const list = await crekWindows({ port });
      let extension = null;
      const p = await findChromeSharedPort(opt.port);
      if (p) {
        const d = await cdpDriver(p);
        try { extension = await d.extensionId(); } finally { await d.release(); }
      }
      const work = list.filter((w) => w.role === 'work');
      const scans = list.filter((w) => w.role === 'scan');
      print({ work, scans, other: list.filter((w) => w.role !== 'work' && w.role !== 'scan'), extension }, [
        ...(work.length ? work.map((w) => `work window ${w.id}: ${w.tabs} tab(s) besides the anchor${w.tab ? `, anchor [${w.tab}]` : ''}${w.legacy ? ' (opened by CREK before 1.14)' : ''}`) : ['work window: not open']),
        ...scans.map((x) => `scan window ${x.id}: ${x.tabs} tab(s) besides the anchor${x.legacy ? ' (opened by CREK before 1.14)' : ''}`),
        `tabs into a chosen window: ${extension ? `yes (chrome-shared extension ${extension})` : 'no — the extension is not there; tabs open by bringing the window forward'}`,
      ]);
      return 0;
    }
    if (cmd === 'close-scan') {
      const r = await closeScan(opt.name, { port });
      print(r, [r.anchor ? `closed ${r.closed} tab(s) of scan ${opt.name}, the anchor last` : `no window of scan ${opt.name} is open`]);
      return 0;
    }
    if (cmd === 'close-work') {
      const r = await closeWork({ port });
      print(r, [r.closed ? 'closed the work window (nothing else was in it)' : r.left.length
        ? `kept the work window — still open in it: ${r.left.map((x) => (x.tab != null ? `[${x.tab}]` : x.url)).join(' ')}`
        : 'no work window is open']);
      return 0;
    }
    const w = cmd === 'work' ? await openWork(opt.urls, { port }) : await openScan(opt.name, opt.urls, { port });
    const warnings = [...(w.warnings ?? [])];
    for (const t of w.tabs ?? []) for (const x of t.warnings ?? []) if (!warnings.includes(x)) warnings.push(x);
    const failed = (w.tabs ?? []).filter((t) => t.error);
    print(w, [
      `${cmd === 'work' ? 'work window' : `scan ${opt.name}`}: window ${w.window_id}${w.created ? ' (opened now, in the background)' : ''}, anchor [${w.anchor_tab ?? '-'}]`,
      `chrome-shared anchor: ${w.anchor}`,
      ...(w.tabs ?? []).map((t) => `${t.tab != null ? `[${t.tab}]` : '-'} | ${t.url}${t.error ? ` | error: ${t.error} — the tab was closed again` : ''}`),
      ...warnings.map((x) => `warning: ${x}`),
    ]);
    return failed.length ? 1 : 0;
  } catch (err) {
    if (!(err instanceof WindowError)) throw err;
    console.error(`error: ${err.message}`);
    return err.code;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main(process.argv.slice(2)));
}
