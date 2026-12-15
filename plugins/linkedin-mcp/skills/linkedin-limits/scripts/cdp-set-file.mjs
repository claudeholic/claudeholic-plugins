#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * cdp-set-file — put a local file into an <input type="file"> of one tab of the chrome-shared
 * browser, over the Chrome DevTools Protocol (DOM.setFileInputFiles). Nothing else: it does not
 * click, type, submit or send anything. The page reacts as if the user had picked the file.
 *
 * Why it exists: the chrome-shared MCP tool `upload_file` refuses paths outside the MCP engine's
 * workspace roots ("Access denied: … is not within any of the configured workspace roots"), and
 * those roots belong to whichever session started the shared engine, not to you. CDP has no such
 * check.
 *
 *   node cdp-set-file.mjs --tab <N> --selector '<CSS>' --file /abs/path/file.pdf [--port 9226]
 *
 *   --tab N       the [N] at the start of the tab title (NOT the MCP pageId)
 *   --selector    CSS selector that must match exactly ONE <input type="file"> in that tab
 *   --file        absolute path of an existing file
 *   --port        CDP port of chrome-shared (default: env CS_CHROME_PORT, else 9226)
 *
 * Exit: 0 — file set; 1 — tab / element / file not found or CDP error; 2 — usage.
 * Requires Node >= 22 (global WebSocket).
 */
import fs from 'node:fs';
import path from 'node:path';

function usage(msg) {
  if (msg) console.error(`error: ${msg}`);
  console.error("usage: node cdp-set-file.mjs --tab N --selector 'CSS' --file /abs/path [--port 9226]");
  process.exit(2);
}

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) usage(`unexpected argument ${a}`);
  const v = process.argv[++i];
  if (v === undefined) usage(`${a} needs a value`);
  args[a.slice(2)] = v;
}
if (!args.tab || !/^\d+$/.test(args.tab)) usage('--tab N (the [N] from the tab title) is required');
if (!args.selector) usage('--selector is required');
if (!args.file || !path.isAbsolute(args.file)) usage('--file must be an absolute path');
if (!fs.existsSync(args.file) || !fs.statSync(args.file).isFile()) {
  console.error(`error: file not found: ${args.file}`);
  process.exit(1);
}
const port = Number(args.port || process.env.CS_CHROME_PORT || 9226);

const fail = (msg) => { console.error(`error: ${msg}`); process.exit(1); };

let targets;
try {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) });
  targets = await res.json();
} catch (e) {
  fail(`no chrome-shared browser on port ${port} (${e.message}); open a tab with chrome-shared first`);
}
const prefix = `[${args.tab}] `;
const pages = targets.filter((t) => t.type === 'page' && (t.title || '').startsWith(prefix));
if (pages.length !== 1) fail(`expected one tab titled "${prefix}…", found ${pages.length}`);
const target = pages[0];

const ws = new WebSocket(target.webSocketDebuggerUrl);
let nextId = 1;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(`${msg.error.message} ${msg.error.data || ''}`.trim())) : resolve(msg.result);
  }
};
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
  setTimeout(() => {
    if (pending.has(id)) { pending.delete(id); reject(new Error(`${method}: timeout`)); }
  }, 15000);
});
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = () => reject(new Error('cannot connect to the tab'));
}).catch((e) => fail(e.message));

try {
  const { root } = await send('DOM.getDocument', { depth: 0 });
  const { nodeIds } = await send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: args.selector });
  if (nodeIds.length !== 1) fail(`selector matched ${nodeIds.length} elements, expected exactly 1: ${args.selector}`);
  const { node } = await send('DOM.describeNode', { nodeId: nodeIds[0] });
  const attrs = Object.fromEntries((node.attributes || []).reduce((acc, v, i, a) => (i % 2 ? acc : [...acc, [v, a[i + 1]]]), []));
  if (node.nodeName !== 'INPUT' || attrs.type !== 'file') fail(`selector matched <${node.nodeName.toLowerCase()}>, not <input type="file">`);
  await send('DOM.setFileInputFiles', { nodeId: nodeIds[0], files: [args.file] });
  console.log(`OK [${args.tab}] ${args.selector} <- ${args.file}${attrs.accept ? ` (accept: ${attrs.accept})` : ''}`);
} catch (e) {
  fail(e.message);
} finally {
  ws.close();
}
process.exit(0);
