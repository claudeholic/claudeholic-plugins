// SPDX-License-Identifier: GPL-3.0-only
// cs-engine and the engine update: the engine file comes from "bin" of the package (any layout), the
// stable entry link and the legacy compat link, the smoke test before a switch, the memory of rejected
// engines; the mux daemon's fast init failure, stable entry and engine-version tag on tools/list, and
// the stub caching the tool list only under the engine version that answered.
// Everything runs on fake packages, a fake npm and a local registry stub in a temporary HOME.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  resolveEngineEntry, linkEntry, smokeTest, ensureCurrentEntry, LEGACY_ENTRY, ENTRY_LINK, PKG,
} from '../lib/cs-engine.mjs';
import { writeFake, LAYOUTS } from './helpers/fake-engine.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ENGINE_CLI = path.join(ROOT, 'lib', 'cs-engine.mjs');
const WRAPPER = path.join(ROOT, 'bin', 'chrome-shared-mcp');
const MUX_SERVER = path.join(ROOT, 'bin', 'chrome-mux-server.mjs');
const MUX_STUB = path.join(ROOT, 'bin', 'chrome-mux-stub.mjs');
const HELPER = fileURLToPath(new URL('./helpers/fake-engine.mjs', import.meta.url));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function sandbox(prefix = 'cs-eng-') {
  const root = fs.mkdtempSync(path.join(tmpdir(), prefix));
  return { root, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    let stdout = '', stderr = '';
    p.stdout.on('data', (c) => { stdout += c; });
    p.stderr.on('data', (c) => { stderr += c; });
    p.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// ---------------------------------------------------------------------------------------------------
// A. resolveEngineEntry
// ---------------------------------------------------------------------------------------------------
test('resolveEngineEntry: the file named in "bin", whatever the layout', () => {
  const sb = sandbox();
  try {
    for (const layout of ['old', 'new', 'string']) {
      const dir = path.join(sb.root, layout);
      const file = writeFake(dir, { layout });
      assert.equal(resolveEngineEntry(dir), fs.realpathSync(file), layout);
      assert.ok(path.isAbsolute(resolveEngineEntry(dir)));
    }
  } finally { sb.done(); }
});

test('resolveEngineEntry: no command in bin, bin leaving the package, missing file, bad package.json', () => {
  const sb = sandbox();
  try {
    const at = (layout) => { const d = path.join(sb.root, layout); writeFake(d, { layout }); return d; };
    assert.throws(() => resolveEngineEntry(at('nobin')), /no "chrome-devtools-mcp" in bin of chrome-devtools-mcp@9\.9\.9/);
    assert.throws(() => resolveEngineEntry(at('evil')), /outside the package/);
    assert.throws(() => resolveEngineEntry(at('missing')), /bin file missing: out\/Default/);
    // "bin" as a string counts only when the package name is the command.
    const s = at('string');
    const pj = path.join(s, 'node_modules', PKG, 'package.json');
    fs.writeFileSync(pj, JSON.stringify({ ...JSON.parse(fs.readFileSync(pj, 'utf8')), name: 'something-else' }));
    assert.throws(() => resolveEngineEntry(s), /no "chrome-devtools-mcp" in bin/);
    // a link inside the package pointing out of it
    const l = at('new');
    const f = path.join(l, 'node_modules', PKG, LAYOUTS.new);
    fs.rmSync(f); fs.writeFileSync(path.join(sb.root, 'outside.js'), '');
    fs.symlinkSync(path.join(sb.root, 'outside.js'), f);
    assert.throws(() => resolveEngineEntry(l), /outside the package/);
    // no package / broken package.json
    fs.mkdirSync(path.join(sb.root, 'empty'));
    assert.throws(() => resolveEngineEntry(path.join(sb.root, 'empty')), /package\.json of chrome-devtools-mcp missing or unreadable/);
    const b = at('old');
    fs.writeFileSync(path.join(b, 'node_modules', PKG, 'package.json'), '{ not json');
    assert.throws(() => resolveEngineEntry(b), /missing or unreadable/);
  } finally { sb.done(); }
});

// ---------------------------------------------------------------------------------------------------
// B. linkEntry
// ---------------------------------------------------------------------------------------------------
test('linkEntry, layout 1.13+: relative entry link, legacy path linked to the same file', () => {
  const sb = sandbox();
  try {
    const dir = path.join(sb.root, '1.17.0');
    const file = fs.realpathSync(writeFake(dir, { layout: 'new', version: '1.17.0' }));
    const r = linkEntry(dir);
    const entry = path.join(dir, ENTRY_LINK);
    assert.equal(r.legacy, 'created');
    assert.equal(fs.readlinkSync(entry), path.join('node_modules', PKG, LAYOUTS.new), 'relative');
    assert.equal(fs.realpathSync(entry), file);
    const legacy = path.join(dir, LEGACY_ENTRY);
    assert.ok(fs.lstatSync(legacy).isSymbolicLink());
    assert.ok(!path.isAbsolute(fs.readlinkSync(legacy)), 'relative');
    assert.equal(fs.realpathSync(legacy), file);
  } finally { sb.done(); }
});

test('linkEntry, layout 1.12: the real legacy file is left alone', () => {
  const sb = sandbox();
  try {
    const dir = path.join(sb.root, '1.12.0');
    const file = fs.realpathSync(writeFake(dir, { layout: 'old', version: '1.12.0' }));
    const r = linkEntry(dir);
    assert.equal(r.legacy, 'exists');
    assert.equal(fs.lstatSync(path.join(dir, LEGACY_ENTRY)).isSymbolicLink(), false);
    assert.equal(fs.realpathSync(path.join(dir, ENTRY_LINK)), file);
  } finally { sb.done(); }
});

test('linkEntry twice, and over a stale entry link: same target, no leftovers', () => {
  const sb = sandbox();
  try {
    const dir = path.join(sb.root, '2.0.0');
    const file = fs.realpathSync(writeFake(dir, { layout: 'new', version: '2.0.0' }));
    linkEntry(dir);
    const again = linkEntry(dir);
    assert.equal(again.legacy, 'exists');
    assert.equal(fs.realpathSync(path.join(dir, ENTRY_LINK)), file);
    fs.rmSync(path.join(dir, ENTRY_LINK));
    fs.symlinkSync('node_modules/nowhere.js', path.join(dir, ENTRY_LINK));
    fs.rmSync(path.join(dir, LEGACY_ENTRY));
    fs.symlinkSync('nowhere.js', path.join(dir, LEGACY_ENTRY)); // dangling legacy link: replaced too
    assert.equal(linkEntry(dir).legacy, 'created');
    assert.equal(fs.realpathSync(path.join(dir, ENTRY_LINK)), file);
    assert.equal(fs.realpathSync(path.join(dir, LEGACY_ENTRY)), file);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('.')), []);
    assert.deepEqual(fs.readdirSync(path.dirname(path.join(dir, LEGACY_ENTRY))).filter((n) => n.startsWith('.')), []);
  } finally { sb.done(); }
});

test('linkEntry on a package without a usable bin: throws, no entry link', () => {
  const sb = sandbox();
  try {
    const dir = path.join(sb.root, '3.0.0');
    writeFake(dir, { layout: 'nobin' });
    assert.throws(() => linkEntry(dir), /no "chrome-devtools-mcp" in bin/);
    assert.equal(fs.existsSync(path.join(dir, ENTRY_LINK)), false);
  } finally { sb.done(); }
});

// ---------------------------------------------------------------------------------------------------
// C. smokeTest
// ---------------------------------------------------------------------------------------------------
async function smokeDir(sb, version = '9.9.9') {
  const dir = path.join(sb.root, version);
  writeFake(dir, { layout: 'new', version });
  linkEntry(dir);
  return path.join(dir, ENTRY_LINK);
}

test('smokeTest ok: version and tools; through the entry link (relative imports from the real path)', async () => {
  const sb = sandbox();
  try {
    const entry = await smokeDir(sb);
    const marker = path.join(sb.root, 'marker.json');
    const r = await smokeTest(entry, { expectVersion: '9.9.9', timeoutMs: 5000, env: { FAKE_MODE: 'ok', FAKE_MARKER: marker } });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.version, '9.9.9');
    assert.deepEqual(r.tools, ['list_pages', 'fake_9_9_9']);
    assert.equal(alive(r.pid), false, 'child is gone');
    const m = JSON.parse(fs.readFileSync(marker, 'utf8'));
    assert.deepEqual(m.argv, ['--browserUrl=http://127.0.0.1:1'], 'never the shared Chrome (no 9227)');
    assert.equal(m.argv.join(' ').includes('9227'), false);
    assert.equal(m.stats, '1');
    assert.equal(m.updates, '1');
  } finally { sb.done(); }
});

test('smokeTest rejects: wrong version, crash (fast, with the reason), garbage, empty tool list', async () => {
  const sb = sandbox();
  try {
    const entry = await smokeDir(sb);
    const smoke = (mode) => smokeTest(entry, { expectVersion: '9.9.9', timeoutMs: 4000, env: { FAKE_MODE: mode } });

    let r = await smoke('wrongversion');
    assert.equal(r.ok, false);
    assert.match(r.error, /9\.9\.9-other != 9\.9\.9/);

    r = await smoke('crash');
    assert.equal(r.ok, false);
    assert.match(r.error, /exited with code 1: boom: fake crash$/);
    assert.ok(r.ms < 1500, `crash noticed in ${r.ms} ms`);

    r = await smoke('garbage');
    assert.equal(r.ok, false);
    assert.match(r.error, /not JSON-RPC on stdout: this is not json/);

    r = await smoke('empty');
    assert.equal(r.ok, false);
    assert.equal(r.error, 'empty tool list');
    for (const x of [r]) assert.equal(alive(x.pid), false);
  } finally { sb.done(); }
});

test('smokeTest hang: timeout, the child is killed', async () => {
  const sb = sandbox();
  try {
    const entry = await smokeDir(sb);
    const r = await smokeTest(entry, { expectVersion: '9.9.9', timeoutMs: 800, env: { FAKE_MODE: 'hang' } });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'timeout after 800 ms');
    assert.ok(r.pid > 0);
    assert.equal(alive(r.pid), false, 'child is gone after the timeout');
  } finally { sb.done(); }
});

test('smokeTest on a file that is not there: rejected, never throws', async () => {
  const r = await smokeTest(path.join(tmpdir(), 'cs-no-such-engine', 'entry'), { timeoutMs: 4000 });
  assert.equal(r.ok, false);
  assert.match(r.error, /^exited with code 1: Error: Cannot find module '.*cs-no-such-engine\/entry'/);
});

// ---------------------------------------------------------------------------------------------------
// D. ensureCurrentEntry (self-heal of an engine installed by plugin <= 1.10.0)
// ---------------------------------------------------------------------------------------------------
test('ensureCurrentEntry: links current once, none without current, throws on a broken current', () => {
  const sb = sandbox();
  try {
    const engineDir = path.join(sb.root, 'engine');
    const file = fs.realpathSync(writeFake(path.join(engineDir, '1.12.0'), { layout: 'old', version: '1.12.0' }));
    assert.equal(ensureCurrentEntry(engineDir), 'none');
    fs.symlinkSync('1.12.0', path.join(engineDir, 'current'));
    assert.equal(ensureCurrentEntry(engineDir), 'linked');
    assert.equal(fs.readlinkSync(path.join(engineDir, '1.12.0', ENTRY_LINK)), path.join('node_modules', PKG, LAYOUTS.old),
      'relative inside the version directory, not through current');
    assert.equal(fs.realpathSync(path.join(engineDir, 'current', ENTRY_LINK)), file);
    assert.equal(ensureCurrentEntry(engineDir), 'ok');

    fs.mkdirSync(path.join(engineDir, 'broken'));
    fs.rmSync(path.join(engineDir, 'current'));
    fs.symlinkSync('broken', path.join(engineDir, 'current'));
    assert.throws(() => ensureCurrentEntry(engineDir), /missing or unreadable/);
    assert.equal(fs.existsSync(path.join(engineDir, 'broken', ENTRY_LINK)), false);
  } finally { sb.done(); }
});

test('CLI: link / smoke / ensure answer in one line with exit 0, 1 or 2', async () => {
  const sb = sandbox();
  try {
    const dir = path.join(sb.root, 'engine', '1.17.0');
    writeFake(dir, { layout: 'new', version: '1.17.0' });
    let r = await run(process.execPath, [ENGINE_CLI, 'link', dir]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, `entry -> node_modules/${PKG}/${LAYOUTS.new} (legacy path linked)\n`);
    r = await run(process.execPath, [ENGINE_CLI, 'smoke', dir, '1.17.0'], { env: { ...process.env, FAKE_MODE: 'ok' } });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^smoke ok: 1\.17\.0, 2 tools, \d+ ms\n$/);
    r = await run(process.execPath, [ENGINE_CLI, 'smoke', dir, '1.17.0'], { env: { ...process.env, FAKE_MODE: 'crash' } });
    assert.equal(r.code, 1);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'exited with code 1: boom: fake crash\n');
    fs.symlinkSync('1.17.0', path.join(sb.root, 'engine', 'current'));
    r = await run(process.execPath, [ENGINE_CLI, 'ensure', path.join(sb.root, 'engine')]);
    assert.deepEqual([r.code, r.stdout], [0, 'ok\n']);
    r = await run(process.execPath, [ENGINE_CLI, 'link', path.join(sb.root, 'nowhere')]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /ENOENT/);
    r = await run(process.execPath, [ENGINE_CLI, 'frobnicate']);
    assert.equal(r.code, 2);
  } finally { sb.done(); }
});

// ---------------------------------------------------------------------------------------------------
// E. The wrapper's background update (--update-worker) in a sandbox
// ---------------------------------------------------------------------------------------------------
async function registry(version) {
  const server = http.createServer((req, res) => {
    if (req.url === `/${PKG}/latest`) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: PKG, version: server.version }));
    } else { res.writeHead(404); res.end('{}'); }
  });
  server.version = version;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return server;
}

function wrapperSandbox() {
  const sb = sandbox('cs-wrap-');
  const plugin = path.join(sb.root, 'plugin');
  fs.mkdirSync(path.join(plugin, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(plugin, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
  fs.copyFileSync(WRAPPER, path.join(plugin, 'bin', 'chrome-shared-mcp'));
  fs.chmodSync(path.join(plugin, 'bin', 'chrome-shared-mcp'), 0o755);
  fs.copyFileSync(ENGINE_CLI, path.join(plugin, 'lib', 'cs-engine.mjs'));
  fs.writeFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'chrome-shared', version: '1.11.0' }, null, 2));
  const home = path.join(sb.root, 'home');
  const cache = path.join(home, '.cache', 'chrome-shared');
  const engine = path.join(cache, 'engine');
  // An engine installed by plugin <= 1.10.0: layout 1.12, no entry link.
  writeFake(path.join(engine, '1.0.0'), { layout: 'old', version: '1.0.0' });
  fs.symlinkSync('1.0.0', path.join(engine, 'current'));
  // A fake npm: `npm install --prefix DIR ... chrome-devtools-mcp@V` writes a fake package of layout
  // FAKE_LAYOUT into DIR and counts its calls.
  const fakebin = path.join(sb.root, 'fakebin');
  fs.mkdirSync(fakebin);
  const count = path.join(sb.root, 'npm-calls');
  fs.writeFileSync(path.join(fakebin, 'npm'), `#!/bin/sh\nexec node "$(dirname "$0")/fake-npm.mjs" "$@"\n`);
  fs.chmodSync(path.join(fakebin, 'npm'), 0o755);
  fs.writeFileSync(path.join(fakebin, 'fake-npm.mjs'), `import fs from 'node:fs';
import { writeFake } from ${JSON.stringify(pathToFileURL(HELPER).href)};
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(count)}, a.join(' ') + '\\n');
if (process.env.FAKE_NPM_FAIL) { console.error('npm ERR! fake network error'); process.exit(1); }
const prefix = a[a.indexOf('--prefix') + 1];
const version = a.find((x) => x.startsWith('${PKG}@')).split('@')[1];
writeFake(prefix, { layout: process.env.FAKE_LAYOUT || 'new', version });
console.log('added 1 package in 0s');
`);
  const calls = () => (fs.existsSync(count) ? fs.readFileSync(count, 'utf8').trim().split('\n').length : 0);
  const read = (f) => fs.readFileSync(path.join(cache, f), 'utf8');
  const has = (f) => fs.existsSync(path.join(cache, f));
  return { ...sb, plugin, home, cache, engine, fakebin, calls, read, has };
}

async function updateWorker(w, port, env = {}) {
  const r = await run(path.join(w.plugin, 'bin', 'chrome-shared-mcp'), ['--update-worker'], {
    env: {
      ...process.env, HOME: w.home, PATH: `${w.fakebin}:${process.env.PATH}`,
      CS_NPM_REGISTRY: `http://127.0.0.1:${port}/`, FAKE_MODE: 'ok', FAKE_LAYOUT: 'new', ...env,
    },
  });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '', 'nothing on the MCP channel');
  return r;
}

test('update worker: new layout installs, links, smoke-tests and switches; old processes keep their path', async () => {
  const w = wrapperSandbox();
  const reg = await registry('2.0.0');
  try {
    await updateWorker(w, reg.address().port);
    const cur = path.join(w.engine, 'current');
    assert.equal(fs.readlinkSync(cur), '2.0.0');
    assert.equal(fs.realpathSync(path.join(cur, ENTRY_LINK)), fs.realpathSync(path.join(w.engine, '2.0.0', 'node_modules', PKG, LAYOUTS.new)));
    assert.equal(fs.realpathSync(path.join(cur, LEGACY_ENTRY)), fs.realpathSync(path.join(cur, ENTRY_LINK)), 'compat link');
    const log = w.read('update.log');
    assert.match(log, /engine 2\.0\.0: entry -> node_modules\/chrome-devtools-mcp\/out\/Default\/gen\/src\/bin\/chrome-devtools-mcp\.js \(legacy path linked\); smoke ok: 2\.0\.0, 2 tools, \d+ ms/);
    assert.match(log, /updated 1\.0\.0 -> 2\.0\.0 \(active from the next session\)/);
    assert.doesNotMatch(log, /failed|rejected/);
    assert.equal(w.has('engine-failed'), false);
    assert.ok(fs.existsSync(path.join(w.engine, '1.0.0')), 'previous engine kept');
    // A process of plugin <= 1.10.0 starts current/<legacy path>: it reaches the new engine.
    const r = await smokeTest(path.join(cur, LEGACY_ENTRY), { expectVersion: '2.0.0', timeoutMs: 5000, env: { FAKE_MODE: 'ok' } });
    assert.equal(r.ok, true, r.error);
    // Up to date: a second run does nothing.
    const before = w.calls();
    await updateWorker(w, reg.address().port);
    assert.equal(w.calls(), before);
  } finally { reg.close(); w.done(); }
});

test('update worker: an engine failing the smoke test is rejected, remembered, retried after a plugin update or 7 days', async () => {
  const w = wrapperSandbox();
  const reg = await registry('2.0.0');
  const port = reg.address().port;
  try {
    await updateWorker(w, port, { FAKE_MODE: 'crash' });
    assert.equal(fs.readlinkSync(path.join(w.engine, 'current')), '1.0.0');
    assert.equal(fs.existsSync(path.join(w.engine, '2.0.0')), false);
    assert.match(w.read('engine-failed'), /^2\.0\.0 1\.11\.0 smoke test: exited with code 1: boom: fake crash\n$/);
    assert.match(w.read('update.log'), /engine 2\.0\.0 rejected: smoke test: exited with code 1: boom: fake crash/);
    assert.equal(w.calls(), 1);

    // The same plugin version does not download it again.
    await updateWorker(w, port, { FAKE_MODE: 'crash' });
    assert.equal(w.calls(), 1);

    // Another plugin version tries once more.
    fs.writeFileSync(path.join(w.plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'chrome-shared', version: '1.11.1' }, null, 2));
    await updateWorker(w, port, { FAKE_MODE: 'crash' });
    assert.equal(w.calls(), 2);
    assert.match(w.read('engine-failed'), /^2\.0\.0 1\.11\.1 /);
    await updateWorker(w, port, { FAKE_MODE: 'crash' });
    assert.equal(w.calls(), 2);

    // After 7 days too — and then a working engine clears the memory.
    const old = new Date(Date.now() - 8 * 24 * 3600 * 1000);
    fs.utimesSync(path.join(w.cache, 'engine-failed'), old, old);
    await updateWorker(w, port, { FAKE_MODE: 'ok' });
    assert.equal(w.calls(), 3);
    assert.equal(fs.readlinkSync(path.join(w.engine, 'current')), '2.0.0');
    assert.equal(w.has('engine-failed'), false);

    // A newer engine than the rejected one is tried at once.
    fs.writeFileSync(path.join(w.cache, 'engine-failed'), '3.0.0 1.11.1 manual\n');
    reg.version = '3.1.0';
    await updateWorker(w, port);
    assert.equal(fs.readlinkSync(path.join(w.engine, 'current')), '3.1.0');
  } finally { reg.close(); w.done(); }
});

test('update worker: an engine held back by hand (engine-failed) is not installed', async () => {
  const w = wrapperSandbox();
  const reg = await registry('2.0.0');
  try {
    fs.writeFileSync(path.join(w.cache, 'engine-failed'), '2.0.0 1.11.0 manual\n');
    await updateWorker(w, reg.address().port);
    assert.equal(w.calls(), 0);
    assert.equal(fs.readlinkSync(path.join(w.engine, 'current')), '1.0.0');
  } finally { reg.close(); w.done(); }
});

test('update worker: no usable bin entry -> rejected; npm failure -> logged, not remembered', async () => {
  const w = wrapperSandbox();
  const reg = await registry('2.0.0');
  try {
    await updateWorker(w, reg.address().port, { FAKE_LAYOUT: 'nobin' });
    assert.equal(fs.readlinkSync(path.join(w.engine, 'current')), '1.0.0');
    assert.equal(fs.existsSync(path.join(w.engine, '2.0.0')), false);
    assert.match(w.read('update.log'), /engine 2\.0\.0 rejected: no usable bin entry: no "chrome-devtools-mcp" in bin of chrome-devtools-mcp@2\.0\.0/);
    assert.match(w.read('engine-failed'), /^2\.0\.0 1\.11\.0 no usable bin entry: /);

    fs.rmSync(path.join(w.cache, 'engine-failed'));
    await updateWorker(w, reg.address().port, { FAKE_NPM_FAIL: '1' });
    assert.match(w.read('update.log'), /npm ERR! fake network error\n.* npm install of chrome-devtools-mcp@2\.0\.0 failed/);
    assert.equal(w.has('engine-failed'), false, 'a network error is retried at the next check');
    assert.equal(fs.existsSync(path.join(w.engine, '2.0.0')), false);
    assert.equal(fs.readlinkSync(path.join(w.engine, 'current')), '1.0.0');
  } finally { reg.close(); w.done(); }
});

// The wrapper's session start, with setsid (proxy, keeper, update worker) and npx replaced by
// recorders: nothing is started but the engine itself (no mux stub in the sandbox copy), which
// exits at once on the closed stdin.
async function sessionStart(w, port, env = {}) {
  for (const tool of ['setsid', 'npx']) {
    fs.writeFileSync(path.join(w.fakebin, tool), `#!/bin/sh\necho "$*" >>"${path.join(w.root, tool + '-calls')}"\n`);
    fs.chmodSync(path.join(w.fakebin, tool), 0o755);
  }
  const marker = path.join(w.root, 'engine-started.json');
  fs.rmSync(marker, { force: true });
  const r = await run(path.join(w.plugin, 'bin', 'chrome-shared-mcp'), [], {
    env: {
      ...process.env, HOME: w.home, PATH: `${w.fakebin}:${process.env.PATH}`, CS_PROXY_PORT: String(await freePort()),
      CS_NPM_REGISTRY: `http://127.0.0.1:${port}/`, FAKE_MODE: 'ok', FAKE_LAYOUT: 'new', FAKE_MARKER: marker, ...env,
    },
  });
  assert.equal(r.code, 0, r.stderr);
  const calls = (tool) => (fs.existsSync(path.join(w.root, `${tool}-calls`)) ? fs.readFileSync(path.join(w.root, `${tool}-calls`), 'utf8') : '');
  return { ...r, engine: fs.existsSync(marker) ? JSON.parse(fs.readFileSync(marker, 'utf8')) : null, setsid: calls('setsid'), npx: calls('npx') };
}

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

test('session start: an engine installed by plugin <= 1.10.0 gets its entry link, no download', async () => {
  const w = wrapperSandbox();
  const reg = await registry('1.0.0');
  try {
    const r = await sessionStart(w, reg.address().port);
    assert.equal(w.calls(), 0, 'no npm');
    assert.equal(fs.realpathSync(path.join(w.engine, 'current', ENTRY_LINK)), fs.realpathSync(path.join(w.engine, '1.0.0', 'node_modules', PKG, LAYOUTS.old)));
    assert.match(w.read('update.log'), /engine 1\.0\.0: entry linked/);
    assert.equal(r.engine?.argv?.length, 1, 'the engine was started through current/entry');
    assert.match(r.engine.argv[0], /^--browserUrl=http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(r.npx, '');
    assert.match(r.setsid, /chrome-lazy-proxy\.mjs/);
    assert.match(r.setsid, /--update-worker/, 'no last-check yet: the update check is started');
  } finally { reg.close(); w.done(); }
});

test('session start without an engine: bootstrap installs and smoke-tests; a recently rejected one falls back to npx', async () => {
  const w = wrapperSandbox();
  const reg = await registry('2.0.0');
  try {
    fs.rmSync(w.engine, { recursive: true });
    let r = await sessionStart(w, reg.address().port);
    assert.equal(fs.readlinkSync(path.join(w.engine, 'current')), '2.0.0');
    assert.match(w.read('update.log'), /engine 2\.0\.0: entry -> .*smoke ok: 2\.0\.0, 2 tools[^\n]*\n.*installed 2\.0\.0 \(bootstrap\)/);
    assert.ok(r.engine, 'the engine was started');
    assert.equal(r.npx, '');

    fs.rmSync(w.engine, { recursive: true });
    fs.writeFileSync(path.join(w.cache, 'engine-failed'), '2.0.0 1.11.0 smoke test: timeout after 30000 ms\n');
    const before = w.calls();
    r = await sessionStart(w, reg.address().port);
    assert.equal(w.calls(), before, 'not downloaded again');
    assert.match(w.read('update.log'), /bootstrap: 2\.0\.0 was rejected recently, falling back to npx for this session/);
    assert.match(r.npx, /^chrome-devtools-mcp@latest --browserUrl=/);
  } finally { reg.close(); w.done(); }
});

// ---------------------------------------------------------------------------------------------------
// F. Nothing else knows the package layout again
// ---------------------------------------------------------------------------------------------------
test('no engine file layout in bin/ or lib/ outside lib/cs-engine.mjs', () => {
  const files = [
    ...fs.readdirSync(path.join(ROOT, 'bin')).map((n) => path.join(ROOT, 'bin', n)),
    ...fs.readdirSync(path.join(ROOT, 'lib')).filter((n) => n.endsWith('.mjs') && n !== 'cs-engine.mjs').map((n) => path.join(ROOT, 'lib', n)),
  ];
  assert.ok(files.length > 10);
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(text, /build\/src\/bin|out\/Default/, path.relative(ROOT, f));
  }
  const wrapper = fs.readFileSync(WRAPPER, 'utf8');
  assert.match(wrapper, /^ENTRY="entry"$/m);
  assert.match(wrapper, /engine_tool smoke "\$dir" "\$version"/);
});

// ---------------------------------------------------------------------------------------------------
// G, H. The mux daemon and the stub, in a sandbox HOME
// ---------------------------------------------------------------------------------------------------
function muxSandbox() {
  // Short root: the daemon's socket path must stay under the 107-byte limit of AF_UNIX.
  const sb = sandbox('cs-m-');
  const cache = path.join(sb.root, '.cache', 'chrome-shared');
  fs.mkdirSync(path.join(cache, 'engine'), { recursive: true });
  const sock = path.join(cache, 'mux.sock');
  assert.ok(Buffer.byteLength(sock) < 104, `socket path too long for AF_UNIX (${sock}); run with a shorter TMPDIR`);
  return { ...sb, home: sb.root, cache, engine: path.join(cache, 'engine'), sock };
}

const muxEnv = (m, extra = {}) => ({ ...process.env, HOME: m.home, CS_ENGINE_IDLE_MS: '0', CLAUDE_CONFIG_DIR: path.join(m.home, '.claude'), FAKE_MODE: 'ok', ...extra });

async function startDaemon(m, entry) {
  const p = spawn(process.execPath, [MUX_SERVER, entry, '--browserUrl=http://127.0.0.1:1'], { env: muxEnv(m), stdio: 'ignore' });
  for (let i = 0; i < 50 && !fs.existsSync(m.sock); i++) await sleep(100);
  assert.ok(fs.existsSync(m.sock), 'daemon socket');
  return p;
}

async function stopDaemon(p) {
  if (p.exitCode !== null || p.signalCode !== null) return;
  p.kill('SIGTERM');
  for (let i = 0; i < 50 && p.exitCode === null && p.signalCode === null; i++) await sleep(100);
  if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
}

// One JSON-RPC request over the daemon socket; resolves the response.
function askDaemon(sock, msg, timeoutMs = 40_000) {
  return new Promise((resolve, reject) => {
    const c = net.connect({ path: sock });
    let buf = '';
    const timer = setTimeout(() => { c.destroy(); reject(new Error('no answer')); }, timeoutMs);
    c.on('connect', () => c.write(JSON.stringify(msg) + '\n'));
    c.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        const r = JSON.parse(line);
        if (r.id === msg.id) { clearTimeout(timer); c.end(); resolve(r); }
      }
    });
    c.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

const call = (id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'list_pages', arguments: {} } });

test('mux daemon: an engine that dies before initialize fails the call at once, not after 30 s', async () => {
  const m = muxSandbox();
  let d;
  try {
    d = await startDaemon(m, path.join(m.root, 'no-such-engine.js'));
    const t0 = Date.now();
    const r = await askDaemon(m.sock, call(7));
    const ms = Date.now() - t0;
    assert.match(r.error?.message ?? '', /^Engine init failed: engine exited before initialize \(code=1 signal=null\): Error: Cannot find module/);
    assert.ok(ms < 5000, `answered in ${ms} ms`);
  } finally { if (d) await stopDaemon(d); m.done(); }
});

test('mux daemon started with the old fixed path uses engine/current/entry when it exists', async () => {
  const m = muxSandbox();
  let d;
  try {
    const dir = path.join(m.engine, '1.0.0');
    writeFake(dir, { layout: 'new', version: '1.0.0' });
    fs.symlinkSync(path.join('node_modules', PKG, LAYOUTS.new), path.join(dir, ENTRY_LINK)); // entry only, no compat link
    fs.symlinkSync('1.0.0', path.join(m.engine, 'current'));
    const oldPath = path.join(m.engine, 'current', LEGACY_ENTRY);
    assert.equal(fs.existsSync(oldPath), false);
    d = await startDaemon(m, oldPath);
    const r = await askDaemon(m.sock, call(8), 10_000);
    assert.deepEqual(r.result?.content?.[0]?.text, 'fake 1.0.0 list_pages', JSON.stringify(r));
    const log = fs.readFileSync(path.join(m.cache, 'mux.log'), 'utf8');
    assert.match(log, new RegExp(`using stable entry ${path.join(m.engine, 'current', 'entry').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} instead of `));
    // tools/list is tagged with the version of the engine that answered.
    const l = await askDaemon(m.sock, { jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }, 10_000);
    assert.equal(l.result?._meta?.['chrome-shared/engineVersion'], '1.0.0');
    assert.deepEqual(l.result.tools.map((t) => t.name), ['list_pages', 'fake_1_0_0']);
  } finally { if (d) await stopDaemon(d); m.done(); }
});

test('mux daemon: engine/current switched back by hand to an engine without entry link gets it on the next start', async () => {
  const m = muxSandbox();
  let d;
  try {
    writeFake(path.join(m.engine, '1.12.0'), { layout: 'old', version: '1.12.0' });
    fs.symlinkSync('1.12.0', path.join(m.engine, 'current'));
    d = await startDaemon(m, path.join(m.engine, 'current', 'entry'));
    const r = await askDaemon(m.sock, call(10), 10_000);
    assert.equal(r.result?.content?.[0]?.text, 'fake 1.12.0 list_pages', JSON.stringify(r));
    assert.match(fs.readFileSync(path.join(m.cache, 'mux.log'), 'utf8'), /engine\/current has no entry link: linked/);
    assert.ok(fs.lstatSync(path.join(m.engine, '1.12.0', ENTRY_LINK)).isSymbolicLink());
  } finally { if (d) await stopDaemon(d); m.done(); }
});

// Start a stub (a session) in the sandbox, do initialize + tools/list, end the session.
async function stubToolsList(m) {
  const p = spawn(process.execPath, [MUX_STUB, path.join(m.engine, 'current', 'entry'), '--browserUrl=http://127.0.0.1:1'],
    { env: muxEnv(m), stdio: ['pipe', 'pipe', 'ignore'] });
  let buf = '';
  const answer = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('stub: no tools/list answer')), 15_000);
    p.stdout.on('data', (c) => {
      buf += c;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        const r = JSON.parse(line);
        if (r.id === 2) { clearTimeout(timer); resolve(r); }
      }
    });
  });
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) + '\n');
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
  try {
    return await answer;
  } finally {
    p.stdin.end();
    for (let i = 0; i < 30 && p.exitCode === null; i++) await sleep(100);
    if (p.exitCode === null) p.kill('SIGKILL');
  }
}

test('stub caches the tool list only under the engine version that answered it', async () => {
  const m = muxSandbox();
  let d;
  const manifest = path.join(m.cache, 'tools-manifest-v2.json'), manifestVer = path.join(m.cache, 'tools-manifest-v2-version.txt');
  try {
    for (const v of ['1.0.0', '2.0.0']) {
      writeFake(path.join(m.engine, v), { layout: 'new', version: v });
      linkEntry(path.join(m.engine, v));
    }
    fs.symlinkSync('1.0.0', path.join(m.engine, 'current'));
    d = await startDaemon(m, path.join(m.engine, 'current', 'entry'));

    // A list cached by a stub of plugin <= 1.10.0 (untagged, maybe under the wrong version) is not read.
    fs.writeFileSync(path.join(m.cache, 'tools-manifest.json'), JSON.stringify({ tools: [{ name: 'stale' }] }));
    fs.writeFileSync(path.join(m.cache, 'tools-manifest-version.txt'), '1.0.0');

    // The daemon's engine (1.0.0) is the current one: cached.
    let r = await stubToolsList(m);
    assert.deepEqual(r.result?.tools?.map((t) => t.name), ['list_pages', 'fake_1_0_0']);
    assert.equal(fs.readFileSync(manifestVer, 'utf8'), '1.0.0');
    // The next session gets it from the cache, not from the daemon.
    const startsBefore = fs.readFileSync(path.join(m.cache, 'mux.log'), 'utf8').split('\n').filter((l) => l.includes('starting engine')).length;
    fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, 'utf8')), tools: [{ name: 'from_cache' }] }));
    r = await stubToolsList(m);
    assert.deepEqual(r.result.tools, [{ name: 'from_cache' }]);
    assert.equal(fs.readFileSync(path.join(m.cache, 'mux.log'), 'utf8').split('\n').filter((l) => l.includes('starting engine')).length, startsBefore);

    // engine/current switched to 2.0.0 while the daemon still runs the 1.0.0 engine: the session gets
    // 1.0.0's list, but it is not stored as 2.0.0's.
    fs.rmSync(manifest); fs.rmSync(manifestVer);
    fs.rmSync(path.join(m.engine, 'current'));
    fs.symlinkSync('2.0.0', path.join(m.engine, 'current'));
    r = await stubToolsList(m);
    assert.deepEqual(r.result.tools.map((t) => t.name), ['list_pages', 'fake_1_0_0']);
    assert.equal(fs.existsSync(manifestVer), false);
    assert.equal(fs.existsSync(manifest), false);
  } finally { if (d) await stopDaemon(d); m.done(); }
});

test('stub does not cache a tool list without the engine-version tag (an older daemon)', async () => {
  const m = muxSandbox();
  const server = net.createServer((s) => {
    let buf = '';
    s.on('data', (c) => {
      buf += c;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const msg = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
        if (msg.method === 'tools/list') s.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'list_pages' }] } }) + '\n');
      }
    });
  });
  try {
    fs.mkdirSync(path.join(m.engine, '1.0.0'));
    fs.symlinkSync('1.0.0', path.join(m.engine, 'current'));
    await new Promise((r) => server.listen(m.sock, r));
    const r = await stubToolsList(m);
    assert.deepEqual(r.result.tools, [{ name: 'list_pages' }]);
    assert.equal(fs.existsSync(path.join(m.cache, 'tools-manifest-v2-version.txt')), false);
  } finally { await new Promise((r) => server.close(r)); m.done(); }
});
