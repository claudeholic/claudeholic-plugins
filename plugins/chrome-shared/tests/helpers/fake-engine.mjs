// SPDX-License-Identifier: GPL-3.0-only
// A fake chrome-devtools-mcp package for tests/engine.test.mjs (not a test file itself).
//
// writeFake(versionDir, {layout, version}) writes <versionDir>/node_modules/chrome-devtools-mcp with a
// package.json ("type": "module", like the real one) and a tiny MCP engine that answers initialize
// (serverInfo.version = version), tools/list and tools/call over stdio. The engine imports
// ./version.js, so it only works when node runs it from its real path (as through the entry link).
// Its behaviour is set by FAKE_MODE: ok | crash | hang | garbage | empty | wrongversion. With
// FAKE_MARKER set it writes its argv, pid and the two CHROME_DEVTOOLS_MCP_* variables there.
import fs from 'node:fs';
import path from 'node:path';

export const NAME = 'chrome-devtools-mcp';
export const LAYOUTS = {
  old: 'build/src/bin/chrome-devtools-mcp.js',            // <= 1.12.0
  new: 'out/Default/gen/src/bin/chrome-devtools-mcp.js',  // 1.13.0 ..
  string: 'out/cli/main.js',                              // "bin": "<path>"
  nobin: 'out/Default/gen/src/bin/chrome-devtools-mcp.js', // bin without the command
  missing: 'out/Default/gen/src/bin/chrome-devtools-mcp.js', // bin names a file that is not there
  evil: '../evil.js',                                     // bin leaves the package
};

export const ENGINE_SRC = `import fs from 'node:fs';
import { VERSION } from './version.js';
const mode = process.env.FAKE_MODE || 'ok';
if (process.env.FAKE_MARKER) {
  fs.writeFileSync(process.env.FAKE_MARKER, JSON.stringify({
    argv: process.argv.slice(2), pid: process.pid,
    stats: process.env.CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS ?? null,
    updates: process.env.CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS ?? null,
  }));
}
if (mode === 'crash') { process.stderr.write('boom: fake crash\\nsecond line\\n'); process.exit(1); }
if (mode === 'garbage') process.stdout.write('this is not json\\n');
const keep = setInterval(() => {}, 1000);
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let buf = '';
process.stdin.on('data', (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
    if (!line || mode === 'hang') continue;
    const m = JSON.parse(line);
    if (m.method === 'initialize') {
      out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} },
        serverInfo: { name: 'fake_devtools', version: mode === 'wrongversion' ? VERSION + '-other' : VERSION } } });
    } else if (m.method === 'tools/list') {
      const tools = mode === 'empty' ? [] : [
        { name: 'list_pages', description: 'fake', inputSchema: { type: 'object', properties: {} } },
        { name: 'fake_' + VERSION.replace(/\\W/g, '_'), description: 'fake', inputSchema: { type: 'object', properties: {} } },
      ];
      out({ jsonrpc: '2.0', id: m.id, result: { tools } });
    } else if (m.method === 'tools/call') {
      out({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'fake ' + VERSION + ' ' + m.params?.name }] } });
    } else if (m.id !== undefined) {
      out({ jsonrpc: '2.0', id: m.id, result: {} });
    }
  }
});
process.stdin.on('end', () => { clearInterval(keep); process.exit(0); });
`;

/** Writes the fake package into <versionDir>/node_modules/chrome-devtools-mcp. Returns the engine file. */
export function writeFake(versionDir, { layout = 'new', version = '9.9.9' } = {}) {
  const pkgDir = path.join(versionDir, 'node_modules', NAME);
  const rel = LAYOUTS[layout];
  if (!rel) throw new Error(`unknown layout ${layout}`);
  const bin = layout === 'string' ? rel : layout === 'nobin' ? { 'other-tool': rel } : { [NAME]: rel };
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'),
    JSON.stringify({ name: NAME, version, type: 'module', bin, main: './index.js' }, null, 2));
  const file = path.resolve(pkgDir, rel);
  if (layout !== 'missing') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/usr/bin/env node\n${ENGINE_SRC}`);
    fs.writeFileSync(path.join(path.dirname(file), 'version.js'), `export const VERSION = ${JSON.stringify(version)};\n`);
  }
  return file;
}
