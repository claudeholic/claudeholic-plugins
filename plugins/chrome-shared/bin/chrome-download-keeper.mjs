#!/usr/bin/env node
// chrome-download-keeper — no "Save as" dialog in the shared Chrome's session
// windows, ever, whether or not the agent armed the download.
//
// Why: every isolatedContext window is a browser context Chrome created over
// CDP (an off-the-record profile). With no CDP download override such a
// context falls back to Chrome's own download handling, which opens the
// system "Save as" dialog on the user's screen. The profile preferences
// (download.prompt_for_download=false, download.default_directory) do not
// change that — tested on Chrome 152. Only Browser.setDownloadBehavior does,
// and Chrome keeps it only while the CDP connection that set it stays open
// (closing that connection puts the context back to the default behaviour —
// unless another connection has set an override since: last writer wins).
//
// So this small resident process keeps one CDP connection to the shared
// Chrome and sets {behavior: "allow", downloadPath: DIR} on every isolated
// context as soon as its first tab appears. Files land in DIR under the
// name the site gives (an existing file of that name is overwritten).
// The shared main window (default context) is left alone: it downloads
// silently into the user's normal download folder by its preferences.
//
//   DIR = $CS_DOWNLOAD_DIR, else <XDG download dir>/chrome-shared
//
// chrome-shared-download (task-specific directory, BEGIN/DONE report) takes a
// lease on its context over the keeper's socket: while it runs, the keeper
// leaves that context alone, and when it exits (in any way — the socket
// closes) the keeper sets its own override again, which Chrome would
// otherwise have dropped together with the command's CDP connection.
//
// Singleton per user and Chrome port (abstract unix socket). A newer plugin
// version replaces an older running keeper. Never starts Chrome: it only
// watches the CDP port directly (not the lazy proxy, which would wake it).
// Logs to stdout (the wrapper sends it to chrome-shared.log).
//
// Second job, because this is the resident process a newer plugin version
// replaces: it keeps the browser on the tab-numbering extension of its own
// plugin version (lib/cs-tabnumbers.mjs). On connecting to Chrome and every
// 10 s it swaps any other copy (e.g. the one an old lazy proxy loaded from an
// old plugin directory) for its own, in place: no Chrome restart, windows and
// tabs stay, tabs keep their numbers. Off with CS_TAB_NUMBERS=0, like the
// proxy's own load.
//
// Third job, for the same reason: leftover plugin processes (lib/cs-procs.mjs).
// Every minute it stops session stubs whose Claude session is gone, and
// replaces an older mux server (only while its engine is not running) and an
// older lazy proxy (only with no open connection) with its own version's
// copy. Never Chrome, never another user's processes. Off with CS_CLEANUP=0.
//
// Fourth job (1.10.0), because this process already watches every new tab: every NEW window of the
// browser — opened by chrome-shared-window, a program's script, new_page, a raw CDP call or the
// user's Ctrl+N — gets the experimental window modules: the configured virtual desktop, and for a
// window with an anchor tab its icon (lib/cs-window-watch.mjs). Windows open when the keeper
// connects are never moved. With both modules off it only reads the config once per new window.
// Off with CS_WINDOW_WATCH=0.
//
// With the cleanup, the files of the experimental window icon (lib/cs-window-icon.mjs) whose
// window is gone — closed by hand, or the browser restarted — are removed: the .desktop entries
// and PNGs of this Chrome port whose window (anchor id, or Chrome window id for windows without
// an anchor) is no longer open — all of them while Chrome is down — older than two minutes. Also
// off with CS_CLEANUP=0.

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {syncTabNumbers, SYNC_MS, COLD_START_GRACE_MS} from '../lib/cs-tabnumbers.mjs';
import {parsePs, parseListeners, planCleanup, stopProcess, startOwn, CLEANUP_MS} from '../lib/cs-procs.mjs';
import {parseAnchor} from '../lib/cs-window.mjs';
import {sweepWindowIcons, openKeys} from '../lib/cs-window-icon.mjs';
import {createWindowWatch} from '../lib/cs-window-watch.mjs';

const PORT = Number(process.env.CS_CHROME_PORT ?? 9226);
const VERSION = (() => {
  try {
    const manifest = new URL('../.claude-plugin/plugin.json', import.meta.url);
    return JSON.parse(fs.readFileSync(manifest, 'utf8')).version ?? '0.0.0';
  } catch { return '0.0.0'; }
})();
const SOCKET = `\0chrome-shared-download-keeper-${process.getuid()}-${PORT}`;
const POLL_MS = 2000;      // how often to look for a (re)started Chrome
const REARM_DELAY_MS = 300; // after a lease ends
const TAB_NUMBERS_EXT = fileURLToPath(new URL('../extension/tab-numbers', import.meta.url));
const TAB_NUMBERS = process.env.CS_TAB_NUMBERS !== '0';

function log(...a) {
  console.log(`${new Date().toISOString()} [download-keeper ${VERSION}:${process.pid}] ${a.join(' ')}`);
}

function downloadDir() {
  if (process.env.CS_DOWNLOAD_DIR) return path.resolve(process.env.CS_DOWNLOAD_DIR);
  let base = '';
  try {
    base = execFileSync('xdg-user-dir', ['DOWNLOAD'], {encoding: 'utf8', timeout: 3000}).trim();
  } catch {}
  // xdg-user-dir answers $HOME when the entry is missing — not a download dir.
  if (!base || base === os.homedir()) base = path.join(os.homedir(), 'Downloads');
  return path.join(base, 'chrome-shared');
}
const DIR = downloadDir();

function cmpVersion(a, b) {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

// ---- Chrome side -----------------------------------------------------------

// The CDP port must belong to this user's Chrome: another user's browser on
// the same port must not get downloads redirected into our home directory.
// Owner uid of the listening socket: `ss` (netlink) first — /proc/net/tcp can
// miss a listening socket on a busy machine. Unknown owner -> go ahead; only
// a socket positively owned by someone else stops the keeper.
function portOwner() {
  try {
    const out = execFileSync('ss', ['-ltnHe', `sport = :${PORT}`], {encoding: 'utf8', timeout: 3000});
    const m = out.match(/\buid:(\d+)/);
    if (m) return Number(m[1]);
  } catch {}
  const hex = PORT.toString(16).toUpperCase().padStart(4, '0');
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let lines;
    try { lines = fs.readFileSync(f, 'utf8').split('\n').slice(1); } catch { continue; }
    for (const l of lines) {
      const c = l.trim().split(/\s+/);
      if (c.length > 7 && c[1].endsWith(`:${hex}`) && c[3] === '0A') return Number(c[7]);
    }
  }
  return null;
}

let cdp = null;            // {ws, send}
let watch = null;          // the window watch of the current connection (lib/cs-window-watch.mjs)
const WINDOW_WATCH = process.env.CS_WINDOW_WATCH !== '0';
const armed = new Set();   // context ids carrying our override
const leases = new Map();  // context id -> number of active leases

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map();
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) return reject(new Error('not connected'));
    const id = nextId++;
    pending.set(id, {resolve, reject});
    ws.send(JSON.stringify({id, method, params}));
  });
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
    } else if (msg.method === 'Target.targetCreated') {
      // Every new tab or worker: (re)arm its context. Cheap, and it repairs
      // an override some other CDP client dropped when it disconnected.
      const ctx = msg.params.targetInfo.browserContextId;
      if (ctx) armContexts([ctx]);
      // A page in a window not seen before: a new window (desktop, icon).
      watch?.onTarget(msg.params.targetInfo);
    }
  });
  return {ws, send, pending};
}

// Arm the given contexts (or all isolated ones). Contexts not listed by
// Target.getBrowserContexts are the default one — skipped. Runs one at a
// time: a lease is acknowledged only after any arming already under way has
// reached Chrome, so the keeper can never overwrite a command's override.
let queue = Promise.resolve();
function armContexts(only) {
  queue = queue.then(() => armNow(only));
  return queue;
}
async function armNow(only) {
  if (!cdp) return;
  try {
    const {browserContextIds} = await cdp.send('Target.getBrowserContexts');
    for (const id of [...armed]) if (!browserContextIds.includes(id)) armed.delete(id);
    for (const ctx of only ?? browserContextIds) {
      if (!browserContextIds.includes(ctx) || leases.get(ctx)) continue;
      await cdp.send('Browser.setDownloadBehavior', {behavior: 'allow', downloadPath: DIR, browserContextId: ctx});
      if (!armed.has(ctx)) log(`armed context ${ctx} -> ${DIR}`);
      armed.add(ctx);
    }
  } catch (e) {
    log(`arming failed: ${e.message}`);
  }
}

function chromePortOpen() {
  return new Promise(resolve => {
    const s = net.connect({port: PORT, host: '127.0.0.1'});
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}

// ---- tab-numbering extension of this plugin version ---------------------------

let connectedAt = 0;
let lastSync = 0;
let syncing = false;
let syncBroken = false; // a refused step: no more tries until Chrome reconnects
async function syncExtension() {
  if (!TAB_NUMBERS || !cdp || syncing || syncBroken) return;
  syncing = true;
  lastSync = Date.now();
  try {
    const r = await syncTabNumbers(cdp.send, TAB_NUMBERS_EXT,
      {allowColdLoad: Date.now() - connectedAt >= COLD_START_GRACE_MS});
    if (r.changed) {
      log(`tab-numbers (${r.reason}): removed ${r.removed.join(', ') || 'nothing'}` +
        (r.loaded ? `; loaded ${TAB_NUMBERS_EXT} as ${r.loaded}` : ''));
    }
  } catch (e) {
    syncBroken = true;
    log(`tab-numbers: ${e.message} — not trying again until Chrome reconnects`);
  } finally {
    syncing = false;
  }
}

let connecting = false;
async function tick() {
  if (cdp) {
    if (Date.now() - lastSync >= SYNC_MS) syncExtension();
    return;
  }
  if (connecting) return;
  connecting = true;
  try {
    if (!(await chromePortOpen())) return;
    const owner = portOwner();
    if (owner !== null && owner !== process.getuid()) {
      log(`port ${PORT} belongs to uid ${owner}, not to this user — not arming`);
      return;
    }
    const {webSocketDebuggerUrl} = await fetch(`http://127.0.0.1:${PORT}/json/version`).then(r => r.json());
    const c = connect(webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      c.ws.addEventListener('open', resolve, {once: true});
      c.ws.addEventListener('error', () => reject(new Error('cannot connect')), {once: true});
    });
    c.ws.addEventListener('close', () => {
      log('connection to Chrome closed — waiting for it to come back');
      for (const p of c.pending.values()) p.reject(new Error('closed'));
      cdp = null;
      watch = null;
      armed.clear();
    });
    cdp = c;
    fs.mkdirSync(DIR, {recursive: true});
    log(`connected to Chrome on ${PORT}; downloads of session windows go to ${DIR}`);
    if (WINDOW_WATCH) {
      // The windows open now are not new: taken as seen before discovery reports their tabs.
      const w = createWindowWatch({
        port: PORT, log,
        windowOf: async id => (await c.send('Browser.getWindowForTarget', {targetId: id})).windowId,
      });
      try {
        const {targetInfos = []} = await c.send('Target.getTargets');
        const ids = [];
        for (const t of targetInfos.filter(x => x.type === 'page')) {
          ids.push(await c.send('Browser.getWindowForTarget', {targetId: t.targetId}).then(r => r.windowId, () => null));
        }
        w.prime(ids);
        watch = w;
      } catch (e) {
        log(`window watch: off for this connection (${e.message})`);
      }
    }
    await cdp.send('Target.setDiscoverTargets', {discover: true});
    await armContexts();
    connectedAt = Date.now();
    syncBroken = false;
    syncExtension();
  } catch (e) {
    log(`connect failed: ${e.message}`);
  } finally {
    connecting = false;
  }
}

// ---- leftover plugin processes ----------------------------------------------

const BIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROXY_PORT = Number(process.env.CS_PROXY_PORT ?? 9227);
const CLEANUP = process.env.CS_CLEANUP !== '0';
const MUX_SOCKET = path.join(os.homedir(), '.cache', 'chrome-shared', 'mux.sock');

// Unknown counts as busy: the proxy is replaced only when we are sure no one uses it.
function proxyBusy() {
  try {
    const out = execFileSync('ss', ['-tnH', 'state', 'established', '(', 'sport', '=', `:${PROXY_PORT}`, ')'],
      {encoding: 'utf8', timeout: 3000});
    return out.trim() !== '';
  } catch { return true; }
}

function listeners() {
  let text = '';
  for (const flags of ['-ltnpH', '-xlpH']) {
    try { text += execFileSync('ss', [flags], {encoding: 'utf8', timeout: 3000}) + '\n'; } catch {}
  }
  return parseListeners(text);
}

async function sweepIcons() {
  try {
    let openIds = null; // null: Chrome is down, every icon file of this port is a leftover
    if (cdp) {
      const {targetInfos = []} = await cdp.send('Target.getTargets');
      openIds = await openKeys({
        targets: targetInfos.map(t => ({type: t.type, url: t.url, title: t.title, target_id: t.targetId})),
        windowOf: async id => (await cdp.send('Browser.getWindowForTarget', {targetId: id})).windowId,
        isAnchorId: t => parseAnchor(t)?.id ?? null,
      });
    } else if (await chromePortOpen()) {
      return; // up, but not connected yet: next time
    }
    const removed = sweepWindowIcons({port: PORT, openIds});
    if (removed.length) log(`cleanup: removed ${removed.length} window-icon file(s) of closed windows: ${removed.map(f => path.basename(f)).join(', ')}`);
  } catch (e) {
    log(`cleanup: window icons: ${e.message}`);
  }
}

let cleaning = false;
async function cleanup() {
  if (!CLEANUP || cleaning) return;
  cleaning = true;
  await sweepIcons();
  try {
    const ps = execFileSync('ps', ['-ww', '-eo', 'pid=,ppid=,uid=,args='], {encoding: 'utf8', timeout: 5000});
    const procs = parsePs(ps);
    const plan = planCleanup(procs, {
      uid: process.getuid(), version: VERSION, proxyBusy: proxyBusy(), listeners: listeners(),
      muxSocket: MUX_SOCKET, proxyAddr: `127.0.0.1:${PROXY_PORT}`,
    });
    for (const step of plan) {
      try {
        const argv = await stopProcess(step.pid, procs.find(p => p.pid === step.pid).argv.join(' '));
        if (!argv) continue;
        log(`cleanup: stopped ${step.role} ${step.version} (pid ${step.pid}): ${step.reason}`);
        if (step.action === 'replace') {
          startOwn(step.role, argv, BIN_DIR);
          log(`cleanup: started ${step.role} ${VERSION} in its place`);
        }
      } catch (e) {
        log(`cleanup: ${step.role} pid ${step.pid}: ${e.message}`);
      }
    }
  } catch (e) {
    log(`cleanup failed: ${e.message}`);
  } finally {
    cleaning = false;
  }
}

// ---- control socket (singleton, version takeover, leases) ------------------

function serve() {
  const server = net.createServer(sock => {
    let buf = '';
    const myLeases = [];
    sock.on('error', () => {});
    sock.on('data', chunk => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.op === 'hello') {
          sock.write(JSON.stringify({version: VERSION, dir: DIR}) + '\n');
        } else if (msg.op === 'quit') {
          log(`replaced by version ${msg.version}`);
          process.exit(0);
        } else if (msg.op === 'lease' && typeof msg.context === 'string') {
          leases.set(msg.context, (leases.get(msg.context) ?? 0) + 1);
          armed.delete(msg.context);
          myLeases.push(msg.context);
          log(`lease on context ${msg.context} (chrome-shared-download)`);
          queue.then(() => sock.write(JSON.stringify({ok: true, dir: DIR}) + '\n'));
        }
      }
    });
    sock.on('close', () => {
      for (const ctx of myLeases) {
        const n = (leases.get(ctx) ?? 1) - 1;
        if (n > 0) leases.set(ctx, n); else leases.delete(ctx);
      }
      if (!myLeases.length) return;
      log(`lease ended on ${[...new Set(myLeases)].join(', ')} — re-arming`);
      setTimeout(() => armContexts([...new Set(myLeases)]), REARM_DELAY_MS);
    });
  });
  return server;
}

function ask(op) {
  return new Promise(resolve => {
    const s = net.connect(SOCKET);
    let buf = '';
    const t = setTimeout(() => { s.destroy(); resolve(null); }, 2000);
    s.on('error', () => { clearTimeout(t); resolve(null); });
    s.on('data', d => {
      buf += d;
      if (buf.includes('\n')) { clearTimeout(t); s.end(); resolve(JSON.parse(buf.split('\n')[0])); }
    });
    s.on('connect', () => s.write(JSON.stringify(op) + '\n'));
    s.on('close', () => { clearTimeout(t); resolve(null); });
  });
}

async function listen(attempt = 0) {
  const server = serve();
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(SOCKET, resolve);
    });
    return true;
  } catch (e) {
    if (e.code !== 'EADDRINUSE' || attempt > 5) throw e;
  }
  const other = await ask({op: 'hello', version: VERSION});
  if (other && cmpVersion(VERSION, other.version) <= 0) return false; // same or newer runs
  if (other) {
    const s = net.connect(SOCKET);
    s.on('error', () => {});
    s.on('connect', () => s.end(JSON.stringify({op: 'quit', version: VERSION}) + '\n'));
  }
  await new Promise(r => setTimeout(r, 500));
  return listen(attempt + 1);
}

if (!(await listen())) process.exit(0);
log(`started (port ${PORT}, dir ${DIR})`);
await tick();
setInterval(tick, POLL_MS);
setTimeout(cleanup, 30_000);
setInterval(cleanup, CLEANUP_MS);
