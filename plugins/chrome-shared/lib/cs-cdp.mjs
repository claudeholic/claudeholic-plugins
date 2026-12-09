// SPDX-License-Identifier: GPL-3.0-only
/**
 * cs-cdp — the minimal Chrome DevTools Protocol client of chrome-shared's own scripts
 * (chrome-shared-window). Talks only to the shared browser: CS_CHROME_PORT (default 9226), or its
 * lazy proxy CS_PROXY_PORT (default 9227), which starts Chrome on the first connection.
 * Never 9222 — that can be the user's everyday browser.
 *
 * Every command has a timeout, so a hung tab fails one call instead of freezing the script.
 * Requires Node >= 22 (built-in WebSocket and fetch).
 */

export const CHROME_PORT = Number(process.env.CS_CHROME_PORT ?? 9226);
export const PROXY_PORT = Number(process.env.CS_PROXY_PORT ?? 9227);
export const COMMAND_TIMEOUT_MS = 30000;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** What /json/version says about the browser on a port; throws when nothing answers. */
export async function browserVersion(port, { timeoutMs = 1500 } = {}) {
  const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/**
 * The port of the shared browser: Chrome's own (9226) when it answers; otherwise its lazy proxy
 * (9227), which starts Chrome — then wait until Chrome's own port answers. null when neither does.
 */
export async function findSharedBrowser({ chromePort = CHROME_PORT, proxyPort = PROXY_PORT, waitMs = 20000 } = {}) {
  try { await browserVersion(chromePort); return chromePort; } catch { /* not up yet */ }
  try { await browserVersion(proxyPort, { timeoutMs: waitMs }); } catch { return null; }
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    try { await browserVersion(chromePort); return chromePort; } catch { await sleep(300); }
  }
  return null;
}

/** Throws unless the URL is http(s): javascript:, file:, data: and the like are never navigated to. */
export function navigableUrl(url) {
  let u;
  try { u = new URL(String(url ?? '').trim()); } catch { throw new Error(`not a URL: ${String(url).slice(0, 80)}`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`refusing to open a ${u.protocol} URL (http and https only)`);
  return u.href;
}

/** Connect to one CDP endpoint. Returns {send, evaluate, close}; send() rejects on a protocol error or a timeout. */
export async function connect(wsUrl, { timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.fail(new Error(m.error.message ?? 'CDP error'));
      else p.ok(m.result ?? {});
    }
  };
  ws.onclose = () => {
    for (const p of pending.values()) { clearTimeout(p.timer); p.fail(new Error('connection closed')); }
    pending.clear();
  };
  await new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error(`cannot connect to ${wsUrl}: timeout`)), timeoutMs);
    ws.onopen = () => { clearTimeout(timer); ok(); };
    ws.onerror = () => { clearTimeout(timer); fail(new Error(`cannot connect to ${wsUrl}`)); };
  });
  const send = (method, params = {}, ms = timeoutMs) => new Promise((ok, fail) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); fail(new Error(`${method} timed out after ${ms} ms`)); }, ms);
    pending.set(id, { ok, fail, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: timeoutMs });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'evaluation failed');
    return r.result?.value;
  };
  return { send, evaluate, close: () => { try { ws.close(); } catch { /* already closed */ } } };
}
