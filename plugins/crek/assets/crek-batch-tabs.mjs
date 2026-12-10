#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
/**
 * crek-batch-tabs — open a batch of postings for the user: one window, the table's order, [N] tabs.
 *
 *   node crek-batch-tabs.mjs open --rows batch.json [--replace 21,22,23]  # a new window
 *   node crek-batch-tabs.mjs open --rows more.json --append-to 33            # after tab [33]
 *   node crek-batch-tabs.mjs check --tabs 31,32,33                          # in table order
 *   node crek-batch-tabs.mjs close --tabs 21,22,23
 *
 * --rows is a JSON array in TABLE ORDER: [{"id":1188,"url":"https://..."}] (or "source_url", or
 * plain URL strings), "-" for stdin. `open` creates the batch in the browser chrome-shared keeps
 * running (CDP, port 9226), in the shared logged-in profile — the profile whose tabs carry the
 * `[N]` title prefix the user points at — and in ONE window of its own, the presentation window:
 * the user's to look at, never the work window of CREK's agents (crek-window.mjs) and never a
 * scan's window:
 *
 *   - the window (since CREK 1.15) is ordered from chrome-shared: `chrome-shared-window open --owner
 *     crek --role batch --name <time-random> --scope browser --shared --front` — a new window in
 *     front, its first tab chrome-shared's anchor page (owner crek, purpose batch), with the
 *     desktop and the icon the user's chrome-shared config sets for every window. Every row then
 *     opens as a background tab after the anchor, so the tab strip runs in the table's order and the
 *     [N] numbers grow in the same order; the first posting is brought to the front at the end.
 *     A batch window left with nothing but its anchor (its tabs replaced, ruled on or closed) is
 *     closed by the next open or close of this session (chrome-shared-window close --if-empty);
 *   - a later row goes into that window through the chrome-shared extension that numbers the tabs
 *     (chrome.tabs.create with the window's id, as crek-window.mjs does) — exact, whatever window
 *     the user clicked into meanwhile, and without taking the focus;
 *   - without the extension, Chrome puts a new tab into the last active window of the profile, so
 *     after every tab the script asks which window it landed in (Browser.getWindowForTarget). A tab
 *     in the wrong window is closed again, the batch window is brought forward
 *     (Target.activateTarget on the batch's last tab) and the row is opened once more; when that
 *     fails too, every tab of this run is closed and the script exits 3 — the batch opens whole and
 *     in order, or not at all;
 *   - tabs open one after another, each loaded (document.readyState) before the next. After a
 *     board the user is signed in to (LinkedIn, Indeed, --paced-hosts) the script waits a random
 *     2–4 s (the pace for showing a batch; browsing and reading those boards keep the 3–6 s of
 *     ats-playbook, *Boards you are signed in to*). A tab is opened
 *     exactly as the browser tools open one; the page is not navigated or clicked, and no site API
 *     is called. The only thing run in a tab is the load check: `document.readyState` through
 *     Runtime.evaluate over the tab's CDP session — the page's content is never read;
 *   - --append-to N adds rows at the end of the window that holds tab [N] (a replacement for a row
 *     that dropped out: it sorts after every row, so the order holds);
 *   - --replace closes the listed tabs once the new ones are all open (the previous batch, leftovers).
 *
 * `check` takes the batch's [N] numbers in table order and says whether they are one window, in
 * order, with no other tab in that window than its anchor. chrome-shared >= 1.10.0 is required
 * (`open` stops with what to update otherwise); only chrome-shared's ports are used, never 9222. `close` closes tabs by [N]; it never closes the
 * browser's last tab. Neither touches any tab not named.
 *
 * Output: one line per tab (or --json). Exit: 0 — done / check passed; 1 — no browser; 2 — usage;
 * 3 — the batch could not be kept in one window (nothing left open); 4 — check found problems.
 * Requires Node >= 22 (built-in WebSocket).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserVersion, connect, navigableUrl, sleep } from './crek-cdp.mjs';
import { cdpDriver as windowDriver, extOpenIn, runCs, WindowError, findChromeSharedPort, CHROME_SHARED_PORTS,
  chromeSharedVersion, chromeSharedProblem } from './crek-window.mjs';

// ---------------------------------------------------------------- pure helpers (tested)

/** Boards the user is signed in to by default; more with --paced-hosts. */
export const SIGNED_IN_HOSTS = ['linkedin.com', 'indeed.com'];

/** True when the URL's host is one of `hosts` or a subdomain of one (indeed.* on any TLD too). */
export function isSignedInBoard(url, hosts = SIGNED_IN_HOSTS) {
  let host;
  try { host = new URL(String(url ?? '').trim()).hostname.toLowerCase(); } catch { return false; }
  if (/(^|\.)indeed\.[a-z]{2,3}(\.[a-z]{2})?$/.test(host)) return true;
  return hosts.some((h) => host === h.toLowerCase() || host.endsWith(`.${h.toLowerCase()}`));
}

/** Pause after a tab, in ms: 2000–4000 at random after a signed-in board, otherwise `quickMs`. */
export function pauseAfter(url, { random = Math.random, hosts = SIGNED_IN_HOSTS, quickMs = 500 } = {}) {
  return isSignedInBoard(url, hosts) ? 2000 + Math.round(random() * 2000) : quickMs;
}

/** The [N] the chrome-shared extension puts in front of a tab title; null when there is none. */
export function tabNumber(title) {
  const m = /^\[(\d+)\] /.exec(String(title ?? ''));
  return m ? Number(m[1]) : null;
}

/** The name of a new batch window: unique (time and a random part), letters, digits and -. */
export function batchName(now = new Date(), random = Math.random) {
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}-${Math.floor(random() * 36 ** 4).toString(36).padStart(4, '0')}`;
}

/** chrome-shared-window's arguments for a new batch window: CREK's, in front, one per batch. */
export function batchArgs(name) {
  return ['open', '--owner', 'crek', '--role', 'batch', '--name', name, '--scope', 'browser', '--shared', '--front', '--json'];
}

/** Is this page (from pages()) a chrome-shared anchor tab? The batch window's first tab is one. */
export function isAnchorPage(p) {
  try { const u = new URL(p?.url ?? ''); return u.protocol === 'file:' && u.pathname.endsWith('/chrome-shared-anchor.html'); } catch { return false; }
}

/** The --rows input → [{id, url}] in the same order; throws on an empty list or a non-http(s) URL. */
export function parseRows(data) {
  const list = Array.isArray(data) ? data : [data];
  const rows = list.map((x, i) => {
    const raw = typeof x === 'string' ? x : x?.url ?? x?.source_url;
    if (!raw) throw new Error(`row ${i + 1}: no url`);
    return { id: typeof x === 'object' ? x.id ?? null : null, url: navigableUrl(raw) };
  });
  if (!rows.length) throw new Error('no rows to open');
  return rows;
}

/**
 * What is wrong with a batch as the user sees it. `batch` — the table's [N] numbers in table order;
 * `tabs` — every page of the browser as {tab, window_id, title, url}. Returns a list of problems
 * (empty = one window, [N] growing along the table, nothing else in that window) and that window.
 */
export function batchProblems(batch, tabs) {
  const problems = [];
  const found = batch.map((n) => tabs.find((x) => x.tab === n) ?? null);
  batch.forEach((n, i) => { if (!found[i]) problems.push(`no tab [${n}]`); });
  const present = found.filter(Boolean);
  const windows = [...new Set(present.map((x) => x.window_id))];
  if (windows.length > 1) {
    problems.push(`the batch is spread over ${windows.length} windows: ${windows.map((w) =>
      present.filter((x) => x.window_id === w).map((x) => `[${x.tab}]`).join(' ')).join(' | ')}`);
  }
  for (let i = 1; i < present.length; i++) {
    if (present[i].tab < present[i - 1].tab) {
      problems.push(`[${present[i].tab}] comes after [${present[i - 1].tab}] in the table but was opened before it — the tab strip is not in table order`);
    }
  }
  const windowId = windows.length === 1 ? windows[0] : null;
  if (windowId != null) {
    for (const x of tabs) {
      // The window's anchor (chrome-shared's first tab, since CREK 1.15) belongs there.
      if (x.window_id === windowId && !batch.includes(x.tab) && !(x.anchor ?? isAnchorPage(x))) {
        problems.push(`another tab in the batch window: ${x.tab != null ? `[${x.tab}]` : '(no number)'} ${String(x.title ?? '').slice(0, 60)} ${x.url ?? ''}`.trim());
      }
    }
  }
  return { problems, window_id: windowId };
}

// ---------------------------------------------------------------- opening (driver-based, tested)

/**
 * Open `rows` in one window, in order. `d` is the browser driver (cdpDriver below, a fake in the
 * tests): create, windowOf, activate, close, waitLoaded, tabNumberOf, sleep, and createIn
 * (windowId, url) → targetId, or null without the chrome-shared extension.
 * `appendTo` = {targetId, windowId}: add to that window instead of opening a new one.
 * Returns {window_id, tabs: [{pos, id, url, target_id, tab, loaded}], warnings}; throws (after
 * closing every tab it opened) when a tab cannot be kept in the batch window.
 */
export async function openBatch(d, rows, { appendTo = null, pause = (url) => pauseAfter(url), browserContextId, focus } = {}) {
  const opened = [];
  const warnings = [];
  let windowId = appendTo?.windowId ?? null;
  let last = appendTo?.targetId ?? null;
  let activated = false;
  const base = browserContextId ? { browserContextId } : {};
  try {
    for (const [i, row] of rows.entries()) {
      let id;
      if (windowId == null) {
        id = await d.create({ url: row.url, newWindow: true, ...base, ...(focus === false ? { focus: false } : {}) });
        windowId = await d.windowOf(id);
      } else {
        id = null;
        if (d.createIn && !base.browserContextId) {
          id = await d.createIn(windowId, row.url).catch(() => null);
          if (id && (await d.windowOf(id)) !== windowId) { await d.close(id); id = null; }
        }
        id ??= await d.create({ url: row.url, background: true, ...base });
        if ((await d.windowOf(id)) !== windowId) {
          await d.close(id);
          await d.activate(last);
          activated = true;
          id = await d.create({ url: row.url, background: true, ...base });
          if ((await d.windowOf(id)) !== windowId) {
            await d.close(id);
            throw new Error(`row ${i + 1} (${row.url}) kept opening outside the batch window — another window took the focus`);
          }
        }
      }
      const entry = { pos: i + 1, id: row.id, url: row.url, target_id: id, tab: null, loaded: false };
      opened.push(entry);
      last = id;
      entry.loaded = await d.waitLoaded(id);
      if (!entry.loaded) warnings.push(`row ${i + 1} did not finish loading: ${row.url}`);
      if (i < rows.length - 1) await d.sleep(pause(row.url));
    }
    for (const t of opened) {
      t.tab = await d.tabNumberOf(t.target_id);
      if (t.tab == null) warnings.push(`row ${t.pos} has no [N] in its title (yet): ${t.url}`);
    }
    if (activated && !appendTo && opened.length) await d.activate(opened[0].target_id);
  } catch (err) {
    for (const t of opened) await d.close(t.target_id).catch(() => {});
    err.closed = opened.length;
    throw err;
  }
  return { window_id: windowId, tabs: opened, warnings };
}

/**
 * A new batch (CREK 1.15): the window is ordered from chrome-shared (`order()` → its answer to
 * `open --owner crek --role batch … --front --json`: {anchor, anchor_target_id, window_id}) — it
 * comes with chrome-shared's anchor tab first, in front, and gets the desktop and the icon of the
 * config like every window. The rows go in after the anchor, in table order (openBatch with
 * appendTo), and the first posting is brought to the front. When the rows cannot be kept in the
 * window, the whole window goes again (`closeWindow(anchorId)`) and the error is thrown.
 */
export async function openOrderedBatch(d, rows, { order, closeWindow, pause } = {}) {
  const w = await order();
  let r;
  try {
    r = await openBatch(d, rows, { appendTo: { targetId: w.anchor_target_id, windowId: w.window_id }, pause });
  } catch (err) {
    await closeWindow(w.anchor).catch(() => {});
    throw err;
  }
  if (r.tabs.length) await d.activate(r.tabs[0].target_id);
  return { ...r, window_id: w.window_id, anchor: w.anchor, anchor_tab: w.anchor_tab ?? null };
}

/**
 * The batch windows of this session that hold nothing but their anchor (their tabs were closed:
 * replaced, ruled on, closed by the user) are closed too — `list()` → chrome-shared-window list
 * --owner crek (this session's windows), `close(id)` → close --if-empty. Never `keep` (the batch
 * just opened). Returns the ids closed.
 */
export async function closeEmptyBatchWindows({ list, close, keep = null }) {
  const out = [];
  for (const w of await list()) {
    if (w.role !== 'batch' || w.id === keep || w.tabs > 0) continue;
    if (await close(w.id)) out.push(w.id);
  }
  return out;
}

async function csBatchCalls(port) {
  const p = [9226, 9227].includes(port) ? null : port;
  return {
    order: async () => {
      const r = await runCs(batchArgs(batchName()), { port: p });
      if (r.code !== 0 || !r.json?.anchor_target_id) throw new WindowError(`the batch window: ${r.stderr || `chrome-shared-window exited ${r.code}`}`);
      return r.json;
    },
    closeWindow: async (id) => runCs(['close', '--anchor', id, '--json'], { port: p }),
    list: async () => {
      const r = await runCs(['list', '--owner', 'crek', '--json'], { port: p });
      return r.code === 0 && Array.isArray(r.json) ? r.json : [];
    },
    closeIfEmpty: async (id) => {
      const r = await runCs(['close', '--anchor', id, '--if-empty', '--json'], { port: p });
      return r.code === 0 && !!r.json?.anchor_closed;
    },
  };
}

// ---------------------------------------------------------------- the real browser

/** A driver over the browser endpoint of a CDP port. */
export async function cdpDriver(port) {
  const { webSocketDebuggerUrl } = await browserVersion(port);
  if (!webSocketDebuggerUrl) throw new Error('no browser endpoint in /json/version');
  const b = await connect(webSocketDebuggerUrl);
  const w = await windowDriver(port);
  let noExtension = false;
  const d = {
    browser: b,
    async create(params) { return (await b.send('Target.createTarget', params)).targetId; },
    /** A background tab in the window, through the chrome-shared extension; null without it. */
    async createIn(windowId, url) {
      if (noExtension) return null;
      const r = await extOpenIn(w, windowId, url);
      if (!r) noExtension = true;
      return r?.target_id ?? null;
    },
    async windowOf(targetId) { return (await b.send('Browser.getWindowForTarget', { targetId })).windowId; },
    async activate(targetId) { if (targetId) await b.send('Target.activateTarget', { targetId }); },
    async close(targetId) { await b.send('Target.closeTarget', { targetId }); },
    async sleep(ms) { await sleep(ms); },
    async waitLoaded(targetId, timeoutMs = 30000) {
      let page;
      try {
        page = await connect(`ws://127.0.0.1:${port}/devtools/page/${targetId}`, { timeoutMs: 10000 });
        const until = Date.now() + timeoutMs;
        while (Date.now() < until) {
          if ((await page.evaluate('document.readyState').catch(() => '')) === 'complete') return true;
          await sleep(400);
        }
        return false;
      } catch { return false; } finally { page?.close(); }
    },
    async tabNumberOf(targetId, timeoutMs = 6000) {
      const until = Date.now() + timeoutMs;
      for (;;) {
        const info = (await b.send('Target.getTargetInfo', { targetId }).catch(() => null))?.targetInfo;
        const n = tabNumber(info?.title);
        if (n != null || Date.now() > until) return n;
        await sleep(300);
      }
    },
    /** Every page of the browser as {target_id, tab, window_id, title, url}. */
    async pages() {
      const { targetInfos } = await b.send('Target.getTargets');
      const out = [];
      for (const x of targetInfos.filter((t) => t.type === 'page')) {
        const w = await b.send('Browser.getWindowForTarget', { targetId: x.targetId }).catch(() => null);
        const p = { target_id: x.targetId, tab: tabNumber(x.title), window_id: w?.windowId ?? null, title: x.title, url: x.url };
        p.anchor = isAnchorPage(p);
        out.push(p);
      }
      return out;
    },
    async close_connection() { b.close(); await w.release().catch(() => {}); },
  };
  return d;
}

/** Close the tabs [N] of `numbers`; never the browser's last page. Returns {closed, missing, kept}. */
export async function closeTabs(d, numbers) {
  const pages = await d.pages();
  const closed = [];
  const missing = [];
  const kept = [];
  let left = pages.length;
  for (const n of numbers) {
    const p = pages.find((x) => x.tab === n);
    if (!p) { missing.push(n); continue; }
    if (left <= 1) { kept.push(n); continue; }
    await d.close(p.target_id);
    closed.push(n);
    left--;
  }
  return { closed, missing, kept };
}

// ---------------------------------------------------------------- CLI

function usage(msg) {
  if (msg) console.error(`error: ${msg}`);
  console.error(`usage: node crek-batch-tabs.mjs open --rows <file|-> [--append-to N] [--replace N,N,...] [options]
       node crek-batch-tabs.mjs check --tabs N,N,... [options]
       node crek-batch-tabs.mjs close --tabs N,N,... [options]

  --rows <file|->       JSON array in table order: {"id", "url"} (or "source_url"), or URL strings
  --append-to N         open the rows at the end of the window that holds tab [N]
  --replace N,N,...     after the rows are open, close these tabs (the previous batch, leftovers)
  --tabs N,N,...        tab numbers ([N] title prefix); for check: in table order
  --paced-hosts h,h     more boards the user is signed in to (2–4 s pause after each), besides
                        ${SIGNED_IN_HOSTS.join(', ')} and indeed.* on any domain
  --port <n>            chrome-shared's debugging port (default: env CS_CHROME_PORT, 9226, 9227)
  --json                machine-readable output`);
  process.exit(2);
}

const nums = (s) => String(s ?? '').split(/[\s,]+/).filter(Boolean).map(Number);

async function main(argv) {
  const [cmd, ...args] = argv;
  if (cmd === '-h' || cmd === '--help') usage();
  if (!['open', 'check', 'close'].includes(cmd)) usage(cmd ? `unknown command ${cmd}` : 'give a command: open, check or close');
  const opt = { hosts: [...SIGNED_IN_HOSTS] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--rows') opt.rows = args[++i];
    else if (a === '--append-to') opt.appendTo = Number(args[++i]);
    else if (a === '--replace') opt.replace = nums(args[++i]);
    else if (a === '--tabs') opt.tabs = nums(args[++i]);
    else if (a === '--paced-hosts') opt.hosts.push(...String(args[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--port') opt.port = Number(args[++i]);
    else if (a === '--json') opt.json = true;
    else if (a === '-h' || a === '--help') usage();
    else usage(`unknown option ${a}`);
  }
  const intList = (l) => l.every((n) => Number.isInteger(n));
  if (cmd === 'open' && !opt.rows) usage('open needs --rows');
  if (cmd !== 'open' && !opt.tabs?.length) usage(`${cmd} needs --tabs`);
  if (opt.tabs && !intList(opt.tabs)) usage('--tabs takes tab numbers, e.g. --tabs 241,242');
  if (opt.replace && !intList(opt.replace)) usage('--replace takes tab numbers');
  if (opt.appendTo !== undefined && !Number.isInteger(opt.appendTo)) usage('--append-to takes a tab number');
  if (opt.port !== undefined && !Number.isInteger(opt.port)) usage('--port takes a port number');

  let rows;
  if (cmd === 'open') {
    try { rows = parseRows(JSON.parse(readFileSync(opt.rows === '-' ? 0 : resolve(opt.rows), 'utf8'))); }
    catch (err) { usage(`cannot read the rows: ${err.message}`); }
  }

  // chrome-shared's browser only (since 1.15 the batch window is chrome-shared's; never 9222).
  if (cmd === 'open') {
    const problem = chromeSharedProblem(chromeSharedVersion());
    if (problem) { console.error(`error: ${problem}`); return 1; }
  }
  const port = await findChromeSharedPort(opt.port);
  if (!port) {
    console.error(`error: chrome-shared's browser did not answer (tried ${(opt.port ? [opt.port] : CHROME_SHARED_PORTS).join(', ')}). `
      + 'Any chrome-shared tool call (list_pages) starts it; then run this again.');
    return 1;
  }
  const d = await cdpDriver(port);
  const cs = await csBatchCalls(port);
  const tidy = async (keep = null) => {
    try { return await closeEmptyBatchWindows({ list: cs.list, close: cs.closeIfEmpty, keep }); } catch { return []; }
  };
  try {
    if (cmd === 'close') {
      const r = await closeTabs(d, opt.tabs);
      r.windows_closed = await tidy();
      if (opt.json) console.log(JSON.stringify(r, null, 1));
      else {
        console.log(`closed: ${r.closed.map((n) => `[${n}]`).join(' ') || '-'}`);
        if (r.missing.length) console.log(`not open: ${r.missing.map((n) => `[${n}]`).join(' ')}`);
        if (r.kept.length) console.log(`kept (the browser's last tab): ${r.kept.map((n) => `[${n}]`).join(' ')}`);
        if (r.windows_closed.length) console.log(`closed the empty batch window(s): ${r.windows_closed.join(' ')}`);
      }
      return 0;
    }
    if (cmd === 'check') {
      const r = batchProblems(opt.tabs, await d.pages());
      if (opt.json) console.log(JSON.stringify(r, null, 1));
      else console.log(r.problems.length ? r.problems.map((p) => `! ${p}`).join('\n') : `ok: ${opt.tabs.length} tabs, one window, in table order`);
      return r.problems.length ? 4 : 0;
    }
    // open
    let appendTo = null;
    if (opt.appendTo !== undefined) {
      const p = (await d.pages()).find((x) => x.tab === opt.appendTo);
      if (!p) { console.error(`error: no tab [${opt.appendTo}] to append to`); return 2; }
      appendTo = { targetId: p.target_id, windowId: p.window_id };
    }
    let r;
    const pause = (url) => pauseAfter(url, { hosts: opt.hosts });
    try {
      // A new batch: its window from chrome-shared (anchor, desktop, icon); --append-to: the old one.
      r = appendTo ? await openBatch(d, rows, { appendTo, pause })
        : await openOrderedBatch(d, rows, { order: cs.order, closeWindow: cs.closeWindow, pause });
    } catch (err) {
      if (err instanceof WindowError) { console.error(`error: ${err.message}`); return 1; }
      console.error(`error: ${err.message}; closed the ${err.closed ?? 0} tab(s) this run had opened — open the batch again`);
      return 3;
    }
    const replaced = opt.replace?.length
      ? await closeTabs(d, opt.replace.filter((n) => !r.tabs.some((t) => t.tab === n)))
      : null;
    const windowsClosed = appendTo ? [] : await tidy(r.anchor);
    const ordered = r.tabs.map((t) => t.tab).filter((n) => n != null);
    const check = appendTo ? { problems: [] } : batchProblems(ordered, await d.pages());
    const out = { ...r, replaced, windows_closed: windowsClosed, problems: check.problems };
    if (opt.json) console.log(JSON.stringify(out, null, 1));
    else {
      for (const t of r.tabs) console.log(`${t.pos} | ${t.tab != null ? `[${t.tab}]` : '-'} | ${t.id != null ? `#${t.id}` : '-'} | ${t.url}`);
      for (const w of r.warnings) console.log(`warning: ${w}`);
      if (r.anchor) console.log(`window: ${r.window_id}, anchor ${r.anchor}${r.anchor_tab ? ` [${r.anchor_tab}]` : ''} (chrome-shared, the first tab)`);
      if (replaced) console.log(`closed: ${replaced.closed.map((n) => `[${n}]`).join(' ') || '-'}${replaced.missing.length ? `; not open: ${replaced.missing.map((n) => `[${n}]`).join(' ')}` : ''}`);
      if (windowsClosed.length) console.log(`closed the empty batch window(s): ${windowsClosed.join(' ')}`);
      for (const p of check.problems) console.log(`! ${p}`);
    }
    return check.problems.length ? 4 : 0;
  } finally {
    await d.close_connection();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main(process.argv.slice(2)));
}
