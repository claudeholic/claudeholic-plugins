// SPDX-License-Identifier: GPL-3.0-only
// crek-window: the work window and a scan's window, found by their anchors and opened in the
// background; tabs put into them without taking the focus; nothing outside them closed, and no
// browser context ever disposed. A fake browser stands in for Chrome: windows, browser contexts,
// the last active window (where Chrome puts a new tab) and the chrome-shared extension.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync, mkdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  tabNumber, validScanName, anchorUrl, isWorkAnchor, isScanAnchor, openableUrl, marker,
  ensureWork, openInWork, ensureScan, openInScan, closeScan, closeWork, status, takeLock, extOpenIn,
} from '../assets/crek-window.mjs';

const SCRIPT = fileURLToPath(new URL('../assets/crek-window.mjs', import.meta.url));
const ASSETS = fileURLToPath(new URL('../assets/', import.meta.url));
const DEFAULT = 'ctx-default';

function fakeBrowser({ extension = true, userWindow = 1, steal = 0 } = {}) {
  let nextWin = 100;
  let nextN = 500;
  let seq = 0;
  let contexts = 0;
  const isolated = [];
  const log = [];
  let lastActive = userWindow;
  let steals = steal; // the user clicks into their own window before the next `steals` creates
  const targets = [{ target_id: 'user-1', type: 'page', url: 'https://example.com/', title: '[5] the user', context_id: DEFAULT, window: userWindow }];
  const add = (url, window, context_id = DEFAULT) => {
    const n = ++nextN;
    const t = { target_id: `t${++seq}`, type: 'page', url, title: `[${n}] ${url}`, context_id, window, n };
    targets.push(t);
    return t;
  };
  const d = {
    log, all: targets,
    async targets() { return targets.map(({ window, n, ...t }) => ({ ...t })); },
    async windowOf(id) {
      const t = targets.find((x) => x.target_id === id);
      if (!t) throw new Error('no target');
      return t.window;
    },
    async create({ url, newWindow, focus, background, browserContextId }) {
      const context_id = browserContextId ?? DEFAULT;
      let window;
      if (newWindow) window = nextWin++;
      else if (browserContextId) window = targets.find((t) => t.context_id === context_id)?.window ?? nextWin++;
      else {
        if (steals > 0) { steals--; lastActive = userWindow; }
        window = lastActive;
      }
      if (newWindow && focus !== false) lastActive = window;
      const t = add(url, window, context_id);
      log.push(`create ${url.startsWith('about:blank#crek-') ? 'marker' : url}${newWindow ? ' new-window' : ''}${focus === false ? ' no-focus' : ''}${background ? ' bg' : ''}${browserContextId ? ` in ${browserContextId}` : ''} -> w${window}`);
      return t.target_id;
    },
    async close(id) {
      const i = targets.findIndex((t) => t.target_id === id);
      if (i >= 0) targets.splice(i, 1);
      log.push(`close ${id}`);
    },
    async activate(id) { lastActive = targets.find((t) => t.target_id === id).window; log.push(`activate ${id}`); },
    async navigate(id, url) { const t = targets.find((x) => x.target_id === id); t.url = url; t.title = `[${t.n}] ${url}`; log.push(`navigate ${id} ${url}`); },
    async createContext() { const c = `ctx-${++contexts}`; isolated.push(c); log.push(`context ${c}`); return c; },
    async isolatedContexts() { return [...isolated]; },
    extCreate: extension ? async (windowId, url) => {
      const t = add(url, windowId);
      log.push(`extension tab ${url.startsWith('about:blank#crek-') ? 'marker' : url} -> w${windowId}`);
      return { tab_id: 1000 + t.n, window_id: windowId, n: t.n };
    } : undefined,
    async extensionId() { return extension ? 'extid' : null; },
    async tabNumberOf(id) { return tabNumber(targets.find((t) => t.target_id === id)?.title); },
    async sleep() {},
    async lock() { log.push('lock'); return async () => { log.push('unlock'); }; },
  };
  return d;
}

test('helpers: tab numbers, scan names, anchors, URLs, markers', () => {
  assert.equal(tabNumber('[21] Senior DevOps'), 21);
  assert.equal(tabNumber('CREK work window — do not close'), null);
  assert.equal(validScanName('crek-scan-20261117-0930'), true);
  for (const bad of ['', 'a', '../x', 'crek scan', 'x'.repeat(81), null]) assert.equal(validScanName(bad), false, String(bad));
  const work = anchorUrl('work');
  assert.match(work, /^file:\/\/.*\/crek-work-anchor\.html$/);
  const scan = anchorUrl('scan', 'crek-scan-20261117-0930');
  assert.match(scan, /crek-anchor\.html\?scan=crek-scan-20261117-0930$/);
  assert.equal(isWorkAnchor({ type: 'page', url: work }), true);
  assert.equal(isWorkAnchor({ type: 'page', url: 'file:///old/version/assets/crek-work-anchor.html' }), true, 'an older plugin version\'s anchor counts');
  assert.equal(isWorkAnchor({ type: 'page', url: 'https://evil.example/crek-work-anchor.html' }), false, 'only a local file');
  assert.equal(isWorkAnchor({ type: 'other', url: work }), false);
  assert.equal(isScanAnchor({ type: 'page', url: scan }, 'crek-scan-20261117-0930'), true);
  assert.equal(isScanAnchor({ type: 'page', url: scan }, 'crek-scan-20261117-0931'), false);
  assert.equal(isScanAnchor({ type: 'page', url: 'file:///x/crek-anchor.html' }, 'crek-scan-20261117-0930'), false);
  assert.equal(openableUrl('https://justjoin.it/a'), 'https://justjoin.it/a');
  assert.equal(openableUrl('file:///home/u/CV/cv.pdf'), 'file:///home/u/CV/cv.pdf');
  assert.throws(() => openableUrl('javascript:alert(1)'), /refusing/);
  assert.throws(() => openableUrl('data:text/html,x'), /refusing/);
  assert.match(marker(() => 0.5), /^about:blank#crek-[a-z0-9]+-[a-z0-9]+$/);
  assert.notEqual(marker(), marker());
});

test('the anchor pages exist and hold no scripts', () => {
  for (const f of ['crek-work-anchor.html', 'crek-anchor.html']) {
    const html = readFileSync(join(ASSETS, f), 'utf8');
    assert.doesNotMatch(html, /<script/i, f);
    assert.match(html, /<title>CREK .*do not close<\/title>/, f);
  }
});

test('the work window opens once, behind the user\'s window, and is found again by its anchor', async () => {
  const d = fakeBrowser();
  const a = await ensureWork(d);
  assert.equal(a.created, true);
  assert.deepEqual(d.log, ['lock', `create ${anchorUrl('work')} new-window no-focus -> w100`, 'unlock']);
  const b = await ensureWork(d);
  assert.equal(b.created, false);
  assert.equal(b.window_id, a.window_id);
  assert.equal(d.log.filter((l) => l.startsWith('create')).length, 1);
});

test('two work windows (two sessions at once): the first is used and a warning says so', async () => {
  const d = fakeBrowser();
  await d.create({ url: anchorUrl('work'), newWindow: true, focus: false });
  await d.create({ url: 'file:///other/version/crek-work-anchor.html', newWindow: true, focus: false });
  const a = await ensureWork(d);
  assert.equal(a.window_id, 100);
  assert.match(a.warnings[0], /2 work windows/);
});

test('a work tab goes into the work window through the extension: no focus change, never the user\'s window', async () => {
  const d = fakeBrowser({ steal: 5 }); // the user keeps clicking into their own window
  const r = await openInWork(d, 'https://boards.greenhouse.io/x/jobs/1');
  assert.equal(r.route, 'extension');
  assert.equal(r.window_id, 100);
  const t = d.all.find((x) => x.target_id === r.target_id);
  assert.equal(t.window, 100);
  assert.equal(t.url, 'https://boards.greenhouse.io/x/jobs/1');
  assert.equal(r.tab, t.n);
  assert.ok(!d.log.some((l) => l.startsWith('activate')), d.log.join('\n'));
  assert.ok(d.log.includes('extension tab marker -> w100'));
  assert.equal(d.all.filter((x) => x.window === 1).length, 1, 'nothing new in the user\'s window');
  assert.deepEqual(r.warnings, []);
});

test('openInWork without a URL leaves the tab on about:blank (the scripts\' own tabs)', async () => {
  const d = fakeBrowser();
  const r = await openInWork(d, null);
  assert.equal(r.url, 'about:blank');
  assert.ok(!d.log.some((l) => l.startsWith('navigate')));
});

test('without the extension: a background tab, and when it lands elsewhere the work window is brought forward once', async () => {
  let d = fakeBrowser({ extension: false });
  await ensureWork(d); // focus: false — the user's window stays the last active one
  let r = await openInWork(d, 'https://example.org/form');
  assert.equal(r.route, 'activate');
  assert.match(r.warnings.join(' '), /brought to the front/);
  assert.equal(d.all.find((x) => x.target_id === r.target_id).window, 100);
  assert.equal(d.all.filter((x) => x.window === 1).length, 1, 'the stray tab was closed');

  d = fakeBrowser({ extension: false });
  const work = await ensureWork(d);
  await d.activate(work.anchor.target_id); // the work window happens to be the last active one
  r = await openInWork(d, 'https://example.org/form', { work });
  assert.equal(r.route, 'background');
  assert.deepEqual(r.warnings, []);
});

test('without the extension, a tab that keeps landing elsewhere is closed and the error has code 3', async () => {
  const d = fakeBrowser({ extension: false, steal: 2 });
  await assert.rejects(openInWork(d, 'https://example.org/form'), (err) => err.code === 3 && /outside the work window/.test(err.message));
  assert.deepEqual(d.all.filter((x) => x.window === 1).map((x) => x.target_id), ['user-1'], 'no tab of ours left in the user\'s window');
});

test('extOpenIn: null without the extension, the extension\'s errors become warnings', async () => {
  assert.equal(await extOpenIn(fakeBrowser({ extension: false }), 100, 'https://x.example/'), null);
  const d = fakeBrowser();
  d.extCreate = async () => { throw new Error('no tabs API'); };
  const warnings = [];
  assert.equal(await extOpenIn(d, 100, 'https://x.example/', warnings), null);
  assert.match(warnings[0], /no tabs API/);
});

test('a scan\'s window: a context of its own, the anchor in a new window without the focus, tabs in the background', async () => {
  const d = fakeBrowser();
  const name = 'crek-scan-20261117-0930';
  const s = await ensureScan(d, name);
  assert.equal(s.created, true);
  assert.equal(s.context_id, 'ctx-1');
  assert.deepEqual(d.log.slice(0, 3), ['lock', 'context ctx-1', `create ${anchorUrl('scan', name)} new-window no-focus in ctx-1 -> w100`]);
  const again = await ensureScan(d, name);
  assert.equal(again.created, false);
  assert.equal(d.log.filter((l) => l.startsWith('context')).length, 1, 'one context per scan');
  const r = await openInScan(d, name, 'https://justjoin.it/x', { scan: again });
  assert.equal(r.window_id, s.window_id);
  assert.ok(d.log.at(-1).startsWith('create https://justjoin.it/x bg in ctx-1 -> w100'), d.log.at(-1));
  assert.deepEqual(r.warnings, []);
  // another scan: another context and window
  const other = await ensureScan(d, 'crek-scan-20261117-1200');
  assert.notEqual(other.context_id, s.context_id);
  await assert.rejects(ensureScan(d, '../etc'), /not a scan name/);
});

test('close-scan closes the scan\'s own tabs, the anchor last, and nothing else; no context is disposed', async () => {
  const d = fakeBrowser();
  const name = 'crek-scan-20261117-0930';
  const s = await ensureScan(d, name);
  await openInScan(d, name, 'https://justjoin.it/a', { scan: s });
  await openInScan(d, name, 'https://nofluffjobs.com/b', { scan: s });
  const otherScan = await ensureScan(d, 'crek-scan-20261117-1200');
  await openInWork(d, 'https://example.org/form');
  const before = d.all.length;
  const r = await closeScan(d, name);
  assert.deepEqual(r, { closed: 3, anchor: true });
  assert.equal(d.all.length, before - 3);
  const closes = d.log.filter((l) => l.startsWith('close'));
  assert.equal(closes.at(-1), `close ${s.anchor.target_id}`, 'the anchor last');
  assert.ok(d.all.some((t) => t.target_id === otherScan.anchor.target_id), 'another scan stays');
  assert.ok(d.all.some((t) => t.target_id === 'user-1'), 'the user\'s tab stays');
  assert.ok(!d.log.some((l) => /dispose/i.test(l)));
  assert.deepEqual(await closeScan(d, name), { closed: 0, anchor: false });
});

test('close-scan refuses an anchor that sits in the user\'s profile', async () => {
  const d = fakeBrowser();
  const name = 'crek-scan-20261117-0930';
  await d.create({ url: anchorUrl('scan', name), background: true }); // default context
  await assert.rejects(closeScan(d, name), /not in an isolated context/);
  assert.ok(!d.log.some((l) => l.startsWith('close')));
});

test('close-work closes only an empty work window and names what is left', async () => {
  const d = fakeBrowser();
  const r1 = await openInWork(d, 'https://example.org/form');
  let r = await closeWork(d);
  assert.equal(r.closed, false);
  assert.deepEqual(r.left.map((x) => x.tab), [r1.tab]);
  await d.close(r1.target_id);
  r = await closeWork(d);
  assert.equal(r.closed, true);
  assert.equal(d.all.filter(isWorkAnchor).length, 0);
  assert.deepEqual(await closeWork(d), { closed: false, left: [] });
});

test('status: the work window, the scans by name, and whether the extension is there', async () => {
  const d = fakeBrowser();
  await openInWork(d, 'https://example.org/form');
  const s0 = await ensureScan(d, 'crek-scan-20261117-0930');
  await openInScan(d, 'crek-scan-20261117-0930', 'https://justjoin.it/a', { scan: s0 });
  await d.create({ url: 'file:///x/crek-anchor.html', background: true }); // an old-style anchor: not a scan of this script
  const s = await status(d);
  assert.deepEqual(s.work.map((w) => w.tabs), [2]);
  assert.deepEqual(s.scans.map((x) => [x.name, x.tabs]), [['crek-scan-20261117-0930', 2]]);
  assert.equal(s.extension, 'extid');
});

test('the lock: one holder at a time, a stale lock is taken over', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'crek-test-window-'));
  try {
    const release = await takeLock('w', { dir });
    await assert.rejects(takeLock('w', { dir, waitMs: 200 }), /holds/);
    await release();
    const again = await takeLock('w', { dir, waitMs: 200 });
    await again();
    mkdirSync(join(dir, 'old.lock'));
    const past = new Date(Date.now() - 60000);
    utimesSync(join(dir, 'old.lock'), past, past);
    const taken = await takeLock('old', { dir, waitMs: 200 });
    await taken();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('no CREK script disposes a browser context or closes the browser', () => {
  for (const f of readdirSync(ASSETS).filter((x) => x.endsWith('.mjs'))) {
    const src = readFileSync(join(ASSETS, f), 'utf8');
    assert.doesNotMatch(src, /send\(\s*['"`]Target\.disposeBrowserContext/, f);
    assert.doesNotMatch(src, /send\(\s*['"`]Browser\.close['"`]/, f);
    assert.doesNotMatch(src, /disposeOnDetach:\s*true/, f);
  }
});

test('CLI: usage errors exit 2 before any browser is contacted', () => {
  const run = (...a) => spawnSync(process.execPath, [SCRIPT, ...a], { encoding: 'utf8' });
  for (const args of [[], ['frobnicate'], ['scan'], ['scan', '--name', '../x'], ['close-scan'],
    ['work', '--url', 'javascript:alert(1)'], ['scan', '--name', 'crek-scan-20261117-0930', '--url', 'file:///etc/passwd'],
    ['status', '--url', 'https://x.example/'], ['work', '--port', 'abc'], ['work', '--bogus']]) {
    const r = run(...args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, /usage:/);
  }
});
