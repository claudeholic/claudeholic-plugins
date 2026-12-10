// SPDX-License-Identifier: GPL-3.0-only
// crek-window (1.14): CREK orders its work window and its scan windows from chrome-shared
// (`chrome-shared-window open --owner crek …`) instead of opening them itself. A fake
// chrome-shared-window (env CS_WINDOW_BIN) records what it was asked and answers like the real one;
// chrome-shared's own tests cover the windows themselves. The browser driver kept for the batch
// window (extOpenIn) is tested with a small fake browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, readdirSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  tabNumber, validScanName, openableUrl, marker, extOpenIn, scanWindowName, scanAnchorId, workArgs, scanArgs,
  urlArgs, csEnv, findCsWindow, CHROME_SHARED_PORTS, compareVersions, chromeSharedVersion, chromeSharedProblem, CS_MIN_VERSION,
} from '../assets/crek-window.mjs';

const SCRIPT = fileURLToPath(new URL('../assets/crek-window.mjs', import.meta.url));
const ASSETS = fileURLToPath(new URL('../assets/', import.meta.url));

// A stand-in for chrome-shared-window: appends its argv and port to $FAKE_LOG, answers from $FAKE_MODE.
const FAKE = `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, port: process.env.CS_CHROME_PORT ?? null }) + '\\n');
const mode = process.env.FAKE_MODE || 'ok';
const out = (o) => { process.stdout.write(JSON.stringify(o)); process.exit(0); };
if (mode === 'old') { console.error('chrome-shared-window: unknown option --owner'); process.exit(2); }
if (mode === 'down') { console.error('chrome-shared-window: the shared Chrome did not answer (ports 9226 and 9227).'); process.exit(1); }
const cmd = args[0];
const at = (k) => args[args.indexOf(k) + 1];
if (cmd === 'open') {
  const id = at('--role') === 'work' ? 'crek-work' : 'crek-scan-' + at('--name');
  const urls = []; args.forEach((a, i) => { if (a === '--url') urls.push(args[i + 1]); if (a === '--file') urls.push('file://' + args[i + 1]); });
  out({ anchor: id, mode: args.includes('--isolated') ? 'isolated' : 'shared', owner: 'crek', role: at('--role'), created: true, window_id: 7, anchor_tab: 40, warnings: [],
    tabs: urls.map((u, i) => (u.includes('fail') ? { target_id: null, tab: null, url: u, error: 'net::ERR_NAME_NOT_RESOLVED', closed: true, warnings: [] }
      : { target_id: 'T' + i, tab: u === 'about:blank' ? null : 41 + i, url: u, route: 'extension', error: null, closed: false, warnings: [] })) });
}
if (cmd === 'tabs') {
  if (mode === 'none') { console.error('chrome-shared-window: no window with anchor x is open'); process.exit(3); }
  out({ anchor: { id: at('--anchor'), mode: mode === 'shared-scan' ? 'shared' : 'isolated' }, tabs: [] });
}
if (cmd === 'close') {
  if (mode === 'none') { console.error('chrome-shared-window: no window with anchor x is open'); process.exit(3); }
  if (args.includes('--if-empty')) out(mode === 'busy' ? { closed: [], kept: [], missing: [], left: [{ tab: 12, url: 'https://form.example/' }], anchor_closed: false } : { closed: [], kept: [], missing: [], left: [], anchor_closed: true });
  out({ closed: [{ tab: 1 }, { tab: 2 }], kept: [], missing: [], anchor_closed: true });
}
if (cmd === 'list') out([{ id: 'crek-work', owner: 'crek', role: 'work', tabs: 2, tab: 40, legacy: null }, { id: 'crek-scan-20261210-2130', owner: 'crek', role: 'scan', tabs: 0, legacy: 'crek' }]);
process.exit(2);
`;

/** A fake chrome-shared plugin of `version` in `dir`: <dir>/cs/bin/chrome-shared-window and its plugin.json. */
function fakePlugin(dir, version, body = FAKE) {
  mkdirSync(join(dir, 'cs', 'bin'), { recursive: true });
  mkdirSync(join(dir, 'cs', '.claude-plugin'), { recursive: true });
  if (version !== null) writeFileSync(join(dir, 'cs', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'chrome-shared', version }));
  const bin = join(dir, 'cs', 'bin', 'chrome-shared-window');
  writeFileSync(bin, body);
  return bin;
}

function sandbox(mode = 'ok', version = '1.10.0') {
  const dir = mkdtempSync(join(tmpdir(), 'crek-win-'));
  const bin = fakePlugin(dir, version);
  const log = join(dir, 'log');
  writeFileSync(log, '');
  const env = { ...process.env, CS_WINDOW_BIN: bin, FAKE_LOG: log, FAKE_MODE: mode, CS_CHROME_PORT: '1', CS_PROXY_PORT: '1' };
  const run = (...a) => spawnSync(process.execPath, [SCRIPT, ...a], { encoding: 'utf8', env, cwd: dir });
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { dir, env, run, calls, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('helpers: tab numbers, scan names, URLs, markers', () => {
  assert.equal(tabNumber('[21] Senior DevOps'), 21);
  assert.equal(tabNumber('chrome-shared window crek-work — crek'), null);
  assert.equal(validScanName('crek-scan-20261117-0930'), true);
  for (const bad of ['', 'a', '../x', 'crek scan', 'x'.repeat(81), null]) assert.equal(validScanName(bad), false, String(bad));
  assert.equal(openableUrl('https://justjoin.it/a'), 'https://justjoin.it/a');
  assert.equal(openableUrl('file:///home/u/cv.pdf'), 'file:///home/u/cv.pdf');
  assert.throws(() => openableUrl('javascript:alert(1)'), /refusing/);
  assert.throws(() => openableUrl('data:text/html,x'), /refusing/);
  assert.match(marker(() => 0.5), /^about:blank#crek-[a-z0-9]+-[a-z0-9]+$/);
});

test('the window orders: the work window for the whole browser, a scan\'s window isolated, under fixed ids', () => {
  assert.equal(scanWindowName('crek-scan-20261210-2130'), '20261210-2130');
  assert.equal(scanAnchorId('crek-scan-20261210-2130'), 'crek-scan-20261210-2130', 'the anchor id is the scan\'s own name');
  assert.equal(scanAnchorId('my-scan'), 'crek-scan-my-scan');
  assert.deepEqual(workArgs(['https://a.example/', 'file:///home/u/cv.pdf']),
    ['open', '--owner', 'crek', '--role', 'work', '--scope', 'browser', '--shared', '--url', 'https://a.example/', '--file', '/home/u/cv.pdf', '--json']);
  assert.deepEqual(scanArgs('crek-scan-20261210-2130'),
    ['open', '--owner', 'crek', '--role', 'scan', '--name', '20261210-2130', '--scope', 'browser', '--isolated', '--json']);
  assert.deepEqual(urlArgs(['about:blank']), ['--url', 'about:blank']);
});

test('the port: chrome-shared\'s own default is left to chrome-shared; any other port is the only one it may use', () => {
  assert.equal(csEnv(9226, { A: '1' }).CS_CHROME_PORT, undefined);
  assert.equal(csEnv(null, { A: '1' }).CS_CHROME_PORT, undefined);
  assert.deepEqual([csEnv(9341, {}).CS_CHROME_PORT, csEnv(9341, {}).CS_PROXY_PORT], ['9341', '9341']);
  // This test runs without CS_CHROME_PORT (or with it): the list never falls back to 9226 when it is set.
  if (process.env.CS_CHROME_PORT) assert.ok(!CHROME_SHARED_PORTS.includes(9226) || process.env.CS_CHROME_PORT === '9226');
  else assert.deepEqual(CHROME_SHARED_PORTS, [9226, 9227]);
  const r = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(pathToFileURL(SCRIPT).href)}).then((m) => console.log(JSON.stringify(m.CHROME_SHARED_PORTS)))`],
    { encoding: 'utf8', env: { ...process.env, CS_CHROME_PORT: '9341', CS_PROXY_PORT: '' } });
  assert.equal(r.stdout.trim(), '[9341]');
  const cdp = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(pathToFileURL(join(ASSETS, 'crek-cdp.mjs')).href)}).then((m) => console.log(JSON.stringify(m.PORTS)))`],
    { encoding: 'utf8', env: { ...process.env, CS_CHROME_PORT: '9341', CS_PROXY_PORT: '9342' } });
  assert.equal(cdp.stdout.trim(), '[9341,9342]');
});

test('chrome-shared-window is found on PATH, or where CS_WINDOW_BIN says', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crek-path-'));
  try {
    writeFileSync(join(dir, 'chrome-shared-window'), '');
    assert.equal(findCsWindow({ PATH: `/nonexistent:${dir}` }), join(dir, 'chrome-shared-window'));
    assert.equal(findCsWindow({ PATH: '/nonexistent' }), null);
    assert.equal(findCsWindow({ PATH: dir, CS_WINDOW_BIN: '/x/y' }), '/x/y');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI work: one order to chrome-shared, the anchor line for the agents, a tab per URL / file', () => {
  const sb = sandbox();
  try {
    const r = sb.run('work', '--url', 'https://form.example/apply', '--file', 'cv.pdf');
    assert.equal(r.status, 0, r.stderr);
    const [call] = sb.calls();
    assert.deepEqual(call.args, ['open', '--owner', 'crek', '--role', 'work', '--scope', 'browser', '--shared',
      '--url', 'https://form.example/apply', '--file', join(sb.dir, 'cv.pdf'), '--json']);
    assert.match(r.stdout, /^work window: window 7 \(opened now, in the background\), anchor \[40\]$/m);
    assert.match(r.stdout, /^chrome-shared anchor: crek-work$/m);
    assert.match(r.stdout, /^\[41\] \| https:\/\/form\.example\/apply$/m);
  } finally { sb.done(); }
});

test('CLI scan: the scan\'s window by its name; a failed URL is reported and exits 1', () => {
  const sb = sandbox();
  try {
    const r = sb.run('scan', '--name', 'crek-scan-20261210-2130', '--url', 'https://board.example/');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(sb.calls()[0].args.slice(0, 9), ['open', '--owner', 'crek', '--role', 'scan', '--name', '20261210-2130', '--scope', 'browser']);
    assert.match(r.stdout, /^chrome-shared anchor: crek-scan-20261210-2130$/m);
    const f = sb.run('scan', '--name', 'crek-scan-20261210-2130', '--url', 'https://fail.example/');
    assert.equal(f.status, 1);
    assert.match(f.stdout, /error: net::ERR_NAME_NOT_RESOLVED/);
  } finally { sb.done(); }
});

test('CLI close-scan: only an isolated window, the whole of it; close-work: only when empty', () => {
  let sb = sandbox();
  try {
    const r = sb.run('close-scan', '--name', 'crek-scan-20261210-2130');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(sb.calls().map((c) => c.args.slice(0, 3)), [['tabs', '--anchor', 'crek-scan-20261210-2130'], ['close', '--anchor', 'crek-scan-20261210-2130']]);
    assert.match(r.stdout, /closed 3 tab\(s\) of scan crek-scan-20261210-2130, the anchor last/);
    const w = sb.run('close-work');
    assert.deepEqual(sb.calls().at(-1).args, ['close', '--anchor', 'crek-work', '--if-empty', '--json']);
    assert.match(w.stdout, /closed the work window/);
  } finally { sb.done(); }
  sb = sandbox('shared-scan');
  try {
    const r = sb.run('close-scan', '--name', 'crek-scan-20261210-2130');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /not in an isolated context/);
    assert.equal(sb.calls().length, 1, 'nothing closed');
  } finally { sb.done(); }
  sb = sandbox('busy');
  try {
    assert.match(sb.run('close-work').stdout, /kept the work window — still open in it: \[12\]/);
  } finally { sb.done(); }
  sb = sandbox('none');
  try {
    assert.match(sb.run('close-scan', '--name', 'crek-scan-20261210-2130').stdout, /no window of scan .* is open/);
    assert.match(sb.run('close-work').stdout, /no work window is open/);
  } finally { sb.done(); }
});

test('CLI status lists CREK\'s windows through chrome-shared, an older CREK\'s ones marked', () => {
  const sb = sandbox();
  try {
    const r = sb.run('status');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(sb.calls()[0].args, ['list', '--all', '--owner', 'crek', '--json']);
    assert.match(r.stdout, /work window crek-work: 2 tab\(s\) besides the anchor, anchor \[40\]/);
    assert.match(r.stdout, /scan window crek-scan-20261210-2130: 0 tab\(s\) besides the anchor \(opened by CREK before 1.14\)/);
  } finally { sb.done(); }
});

test('versions: the comparison CREK\'s requirement rests on', () => {
  assert.equal(CS_MIN_VERSION, '1.10.0');
  assert.equal(compareVersions('1.9.0', '1.10.0'), -1, 'numbers, not strings');
  assert.equal(compareVersions('1.9.0', '1.9.0'), 0);
  assert.equal(compareVersions('1.8.2', '1.9.0'), -1);
  assert.equal(compareVersions('1.10.0', '1.9.0'), 1, 'numbers, not strings');
  assert.equal(compareVersions('2.0', '1.9.0'), 1);
  assert.equal(compareVersions('1.9', '1.9.0'), 0);
});

test('chrome-shared\'s version is read next to the chrome-shared-window found; older than 1.10.0 or missing is a problem with the fix', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crek-csv-'));
  try {
    const bin = fakePlugin(dir, '1.8.0');
    assert.deepEqual(chromeSharedVersion({ CS_WINDOW_BIN: bin }), { bin, version: '1.8.0' });
    // The bin/ directory on PATH, as Claude Code puts it there.
    assert.deepEqual(chromeSharedVersion({ PATH: join(dir, 'cs', 'bin') }), { bin, version: '1.8.0' });
    // A symlink to it: the plugin.json of the real place counts.
    symlinkSync(bin, join(dir, 'link'));
    assert.equal(chromeSharedVersion({ CS_WINDOW_BIN: join(dir, 'link') }).version, '1.8.0');
    assert.match(chromeSharedProblem({ bin, version: '1.8.0' }), /chrome-shared 1\.8\.0 is too old — CREK needs chrome-shared >= 1\.10\.0.*claude plugin update chrome-shared@claudeholic-plugins/);
    assert.match(chromeSharedProblem({ bin, version: '1.9.0' }), /1\.9\.0 is too old/);
    assert.equal(chromeSharedProblem({ bin, version: '1.10.0' }), null);
    assert.equal(chromeSharedProblem({ bin, version: '1.10.2' }), null);
    assert.match(chromeSharedProblem({ bin: null, version: null }), /not installed or not enabled.*claude plugin install chrome-shared@claudeholic-plugins/);
    assert.match(chromeSharedProblem({ bin, version: null }), /cannot be read/);
    assert.deepEqual(chromeSharedVersion({ PATH: '/nonexistent' }), { bin: null, version: null });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the plugin manifest declares chrome-shared >= CS_MIN_VERSION as a dependency', () => {
  const m = JSON.parse(readFileSync(fileURLToPath(new URL('../.claude-plugin/plugin.json', import.meta.url)), 'utf8'));
  assert.deepEqual(m.dependencies, [{ name: 'chrome-shared', marketplace: 'claudeholic-plugins', version: `>=${CS_MIN_VERSION}` }]);
});

test('chrome-shared missing, too old or its browser down: exit 1 with the reason; nothing is asked of an old one', () => {
  let sb = sandbox('ok', '1.8.1');
  try {
    const r = sb.run('work');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /chrome-shared 1\.8\.1 is too old — CREK needs chrome-shared >= 1\.10\.0/);
    assert.match(r.stderr, /claude plugin update chrome-shared@claudeholic-plugins/);
    assert.deepEqual(sb.calls(), [], 'the old chrome-shared-window is never run');
  } finally { sb.done(); }
  sb = sandbox('old');
  try {
    const r = sb.run('work');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /chrome-shared is too old.*>= 1\.10\.0/);
  } finally { sb.done(); }
  sb = sandbox('down');
  try {
    const r = sb.run('work');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /did not answer/);
  } finally { sb.done(); }
  const r = spawnSync(process.execPath, [SCRIPT, 'work'], { encoding: 'utf8', env: { ...process.env, CS_WINDOW_BIN: '', PATH: '/nonexistent' } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /chrome-shared is not installed or not enabled.*claude plugin install/);
});

test('openWorkTab and openScanTab: a tab of the script\'s own, on about:blank or a file', async () => {
  const sb = sandbox();
  const keep = { ...process.env };
  try {
    Object.assign(process.env, { CS_WINDOW_BIN: sb.env.CS_WINDOW_BIN, FAKE_LOG: sb.env.FAKE_LOG, FAKE_MODE: 'ok' });
    const { openWorkTab, openScanTab } = await import('../assets/crek-window.mjs');
    const t = await openWorkTab(9341);
    assert.deepEqual([t.id, t.tab, t.webSocketDebuggerUrl], ['T0', null, 'ws://127.0.0.1:9341/devtools/page/T0']);
    assert.deepEqual(sb.calls()[0], { args: workArgs(['about:blank']), port: '9341' });
    await openWorkTab(9341, 'file:///tmp/cv.html');
    assert.deepEqual(sb.calls()[1].args.slice(-3), ['--file', '/tmp/cv.html', '--json']);
    const s = await openScanTab(9341, 'crek-scan-20261210-2130');
    assert.equal(s.id, 'T0');
    assert.deepEqual(sb.calls()[2].args, scanArgs('crek-scan-20261210-2130', ['about:blank']));
    await assert.rejects(openWorkTab(9341, 'https://fail.example/'), /net::ERR_NAME_NOT_RESOLVED/);
  } finally {
    for (const k of ['CS_WINDOW_BIN', 'FAKE_LOG', 'FAKE_MODE']) if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k];
    sb.done();
  }
});

test('extOpenIn (the batch window): null without the extension, the extension\'s errors become warnings', async () => {
  const fake = (extCreate) => ({ extCreate, async targets() { return []; }, async sleep() {}, async close() {} });
  assert.equal(await extOpenIn(fake(undefined), 100, 'https://x.example/'), null);
  const warnings = [];
  assert.equal(await extOpenIn(fake(async () => { throw new Error('no tabs API'); }), 100, 'https://x.example/', warnings), null);
  assert.match(warnings[0], /no tabs API/);
});

test('CREK opens no anchored window itself any more, and ships no anchor page of its own', () => {
  const src = readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(src, /newWindow:\s*true/);
  assert.doesNotMatch(src, /createBrowserContext/);
  for (const f of ['crek-work-anchor.html', 'crek-anchor.html']) assert.equal(existsSync(join(ASSETS, f)), false, f);
});

test('no CREK script disposes a browser context or closes the browser', () => {
  for (const f of readdirSync(ASSETS).filter((x) => x.endsWith('.mjs'))) {
    const src = readFileSync(join(ASSETS, f), 'utf8');
    assert.doesNotMatch(src, /send\(\s*['"`]Target\.disposeBrowserContext/, f);
    assert.doesNotMatch(src, /send\(\s*['"`]Browser\.close['"`]/, f);
    assert.doesNotMatch(src, /disposeOnDetach:\s*true/, f);
  }
});

test('CLI: usage errors exit 2 before chrome-shared is asked', () => {
  const sb = sandbox();
  try {
    for (const args of [[], ['frobnicate'], ['scan'], ['scan', '--name', '../x'], ['close-scan'],
      ['work', '--url', 'javascript:alert(1)'], ['scan', '--name', 'crek-scan-20261117-0930', '--url', 'file:///etc/passwd'],
      ['scan', '--name', 'crek-scan-20261117-0930', '--file', 'cv.pdf'],
      ['status', '--url', 'https://x.example/'], ['work', '--port', 'abc'], ['work', '--bogus']]) {
      const r = sb.run(...args);
      assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
      assert.match(r.stderr, /usage:/);
    }
    assert.deepEqual(sb.calls(), []);
  } finally { sb.done(); }
});
