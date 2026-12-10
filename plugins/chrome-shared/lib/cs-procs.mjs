// SPDX-License-Identifier: GPL-3.0-only
// Leftover plugin processes: which ones the download keeper may end or replace.
//
// Processes of this plugin (all `node <cache>/chrome-shared/<version>/bin/<script>.mjs`):
// - chrome-mux-stub    one per Claude session (the session's MCP server). Ends when the session
//                      closes its stdin. One whose session is gone (no `claude` among its
//                      ancestors) is an orphan: it is stopped.
// - chrome-mux-server  singleton (unix socket ~/.cache/chrome-shared/mux.sock), started by the
//                      first stub that needed it and never replaced: it stays on the version of
//                      that stub. Holds the MCP engine as a child while busy (idle shutdown after
//                      2 h). An older one is replaced only with no engine child (no browser work
//                      in progress); connected stubs reconnect by themselves on their next call.
// - chrome-lazy-proxy  singleton on port 9227, started by the wrapper of the first session and
//                      never replaced. An older one is replaced only with no open connection on
//                      its port (the engine holds one while it is up).
// - chrome-download-keeper  replaces older copies of itself (version takeover), not handled here.
// Chrome itself is never touched (it is not one of these scripts), nor any process of another
// user, nor a script outside a versioned plugin directory (a development copy).

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const CLEANUP_MS = 60_000;
const SCRIPT_RE = /\/chrome-shared\/(\d+\.\d+\.\d+)\/bin\/(chrome-mux-stub|chrome-mux-server|chrome-lazy-proxy|chrome-download-keeper)\.mjs$/;

/** Lines of `ps -eo pid=,ppid=,uid=,args=` -> [{pid, ppid, uid, args, argv}] (argv split on spaces). */
export function parsePs(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*\S)\s*$/.exec(line);
    if (!m) continue;
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]), args: m[4], argv: m[4].split(/\s+/) });
  }
  return out;
}

/**
 * Listening sockets with their owner, from `ss -ltnpH` and `ss -xlpH` text (only the caller's own
 * processes show a pid) -> Map(pid -> [local address or socket path]).
 */
export function parseListeners(text) {
  const map = new Map();
  for (const line of String(text ?? '').split('\n')) {
    const cols = line.trim().split(/\s+/);
    const i = cols.indexOf('LISTEN');
    if (i < 0) continue;
    const local = cols[i + 3];
    for (const m of line.matchAll(/pid=(\d+)/g)) {
      const pid = Number(m[1]);
      if (!map.has(pid)) map.set(pid, []);
      map.get(pid).push(local);
    }
  }
  return map;
}

const base = (p) => String(p ?? '').split('/').pop();

/** {role, version} for a process of this plugin, else null. */
export function pluginProcess(p) {
  if (!p?.argv || base(p.argv[0]) !== 'node') return null;
  const m = SCRIPT_RE.exec(p.argv[1] ?? '');
  return m ? { role: m[2].replace(/^chrome-/, ''), version: m[1] } : null;
}

/** A Claude Code process: the `claude` binary, or node running the claude-code package. */
export function isClaude(p) {
  if (!p?.argv) return false;
  if (base(p.argv[0]) === 'claude') return true;
  return base(p.argv[0]) === 'node' && /(^|\/)(claude|@anthropic-ai\/claude-code\/cli\.js)$/.test(p.argv[1] ?? '');
}

/** True when a `claude` process is among the ancestors of `p` (its session is still alive). */
export function hasClaudeAncestor(p, byPid) {
  const seen = new Set();
  let cur = byPid.get(p.ppid);
  while (cur && !seen.has(cur.pid) && cur.pid > 1) {
    if (isClaude(cur)) return true;
    seen.add(cur.pid);
    cur = byPid.get(cur.ppid);
  }
  return false;
}

export function cmpVersion(a, b) {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

/**
 * What the keeper (plugin `version`, user `uid`) does with the processes in `procs`.
 * `proxyBusy`: there is an open connection on the proxy port. A singleton is replaced only when
 * it listens where this keeper's own copy would: the server on `muxSocket`, the proxy on
 * `proxyAddr` (from `listeners`, see parseListeners) — never a copy run with another HOME or port.
 * Returns
 * [{pid, role, version, action: 'stop' | 'replace', reason}] — 'stop': SIGTERM;
 * 'replace': SIGTERM, then start this version's copy in its place.
 */
export function planCleanup(procs, { uid, version, proxyBusy = true, listeners = new Map(), muxSocket, proxyAddr }) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const plan = [];
  for (const p of procs) {
    if (p.uid !== uid) continue;
    const info = pluginProcess(p);
    if (!info) continue;
    const older = cmpVersion(info.version, version) < 0;
    const listensOn = (addr) => Boolean(addr) && (listeners.get(p.pid) ?? []).includes(addr);
    const entry = (action, reason) => plan.push({ pid: p.pid, role: info.role, version: info.version, action, reason });
    if (info.role === 'mux-stub') {
      if (!hasClaudeAncestor(p, byPid)) entry('stop', 'no Claude session above it (orphan)');
    } else if (info.role === 'mux-server' && older && listensOn(muxSocket)) {
      const engine = procs.some((c) => c.ppid === p.pid);
      if (!engine) entry('replace', `older version ${info.version}, engine not running`);
    } else if (info.role === 'lazy-proxy' && older && !proxyBusy && listensOn(proxyAddr)) {
      entry('replace', `older version ${info.version}, no open connection`);
    }
  }
  return plan;
}

// ---- carrying out a step (used by the keeper; tested on test processes only) ----

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cmdline(pid) {
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean); } catch { return null; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/**
 * SIGTERM to `pid`, but only while it still runs `expectedArgs` (the command line the plan saw:
 * no pid reuse). Waits up to 5 s for it to exit. Returns its argv, or null when it is not that
 * process any more; throws when it does not exit.
 */
export async function stopProcess(pid, expectedArgs) {
  const argv = cmdline(pid);
  if (!argv || argv.join(' ') !== expectedArgs) return null;
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 50 && alive(pid); i++) await sleep(100);
  if (alive(pid)) throw new Error(`pid ${pid} did not exit on SIGTERM`);
  return argv;
}

/**
 * Starts the copy of `role` from `binDir` (this plugin version) in place of a stopped one, detached
 * like the originals. The mux server gets the old one's engine and flags (`oldArgv` after the script).
 */
export function startOwn(role, oldArgv, binDir) {
  if (role === 'lazy-proxy') {
    spawn(process.execPath, [path.join(binDir, 'chrome-lazy-proxy.mjs')],
      { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref();
  } else if (role === 'mux-server') {
    spawn(process.execPath, [path.join(binDir, 'chrome-mux-server.mjs'), ...oldArgv.slice(2)], {
      detached: true, stdio: 'ignore',
      env: { ...process.env, CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1', CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1' },
    }).unref();
  }
}
