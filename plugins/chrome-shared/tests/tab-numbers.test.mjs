// SPDX-License-Identifier: GPL-3.0-only
// Tab Numbers extension, background title check: when a title lacks the tab's own "[N]", what
// the background writes, which pages it may touch, and the guard (5 restores per tab in 10 s,
// then nothing until the tab loads a new page). Then the switch to a newer copy of the
// extension: tabs keep their numbers (adoptNumbers), and the keeper's plan and CDP steps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  RESTORE_LIMIT, RESTORE_WINDOW_MS, adoptNumbers, guardStep, hasOwnPrefix, isRestorableUrl, prefixNumber, restoredTitle,
  stripPrefix,
} from '../extension/tab-numbers/title-guard.js';
import { planTabNumbers, syncTabNumbers, SYNC_MS, COLD_START_GRACE_MS } from '../lib/cs-tabnumbers.mjs';

test('the guard numbers are the ones the user chose', () => {
  assert.equal(RESTORE_LIMIT, 5);
  assert.equal(RESTORE_WINDOW_MS, 10_000);
});

test('hasOwnPrefix: the own [N] followed by a space or nothing counts', () => {
  assert.equal(hasOwnPrefix('[3] Michal Dzwoniarski - CV', 3), true);
  assert.equal(hasOwnPrefix('[3]', 3), true, 'a page without a title of its own shows "[3]" (Chrome trims)');
  assert.equal(hasOwnPrefix('[3]\tx', 3), true);
});

test('hasOwnPrefix: missing, foreign or look-alike prefixes do not count', () => {
  assert.equal(hasOwnPrefix('Michal Dzwoniarski - CV', 3), false, 'PDF viewer title');
  assert.equal(hasOwnPrefix('bez_tytulu.pdf', 3), false);
  assert.equal(hasOwnPrefix('', 3), false);
  assert.equal(hasOwnPrefix('[4] x', 3), false, 'another number');
  assert.equal(hasOwnPrefix('[31] x', 3), false, '[3] is not a prefix of [31]');
  assert.equal(hasOwnPrefix('[3]x', 3), false, 'no space after the bracket');
  assert.equal(hasOwnPrefix(' [3] x', 3), false);
  assert.equal(hasOwnPrefix(undefined, 3), false);
});

test('hasOwnPrefix: a tab without a number is left alone', () => {
  assert.equal(hasOwnPrefix('anything', undefined), true);
  assert.equal(hasOwnPrefix('anything', null), true);
});

test('restoredTitle: own prefix in front of the shown title, one old prefix replaced', () => {
  assert.equal(restoredTitle('Michal Dzwoniarski - CV', 14), '[14] Michal Dzwoniarski - CV');
  assert.equal(restoredTitle('[7] x', 14), '[14] x');
  assert.equal(restoredTitle('[7]', 14), '[14] ');
  assert.equal(restoredTitle('', 2), '[2] ');
  assert.equal(stripPrefix('[1] [2] x'), '[2] x', 'only one prefix, like the content script');
});

test('restoredTitle result always passes hasOwnPrefix (no restore loop)', () => {
  for (const t of ['', 'x', '[9] y', '[9]', '  lead', 'obraz.png (64×48)']) {
    const r = restoredTitle(t, 9).trim(); // Chrome trims what document.title holds
    assert.equal(hasOwnPrefix(r, 9), true, JSON.stringify(t));
  }
});

test('isRestorableUrl: http, https and file only; not chrome://, not the extension store', () => {
  for (const u of ['http://127.0.0.1:9252/a.pdf', 'https://example.com/', 'file:///home/u/a.pdf', 'https://chrome.google.com/search'])
    assert.equal(isRestorableUrl(u), true, u);
  for (const u of ['chrome://extensions/', 'chrome-extension://abc/index.html', 'about:blank', 'data:text/html,x',
    'view-source:https://example.com/', 'https://chromewebstore.google.com/detail/x', 'https://chrome.google.com/webstore/detail/x',
    'devtools://devtools/x', '', undefined, 'not a url'])
    assert.equal(isRestorableUrl(u), false, String(u));
});

test('guardStep: five restores allowed, the sixth within 10 s trips the guard', () => {
  let e;
  for (let i = 0; i < 5; i++) {
    const s = guardStep(e, 1000 + i * 800);
    assert.equal(s.allowed, true, `restore ${i + 1}`);
    e = s.entry;
  }
  const sixth = guardStep(e, 1000 + 5 * 800);
  assert.equal(sixth.allowed, false);
  assert.equal(sixth.entry.tripped, true);
});

test('guardStep: once tripped it stays off, even after the window has passed', () => {
  let e = { times: [1, 2, 3, 4, 5], tripped: false };
  e = guardStep(e, 6).entry;
  assert.equal(e.tripped, true);
  const later = guardStep(e, 6 + 60_000);
  assert.equal(later.allowed, false);
  assert.equal(later.entry.tripped, true);
});

test('guardStep: restores older than 10 s drop out (slow, steady restores never trip)', () => {
  let e;
  for (let i = 0; i < 50; i++) {
    const s = guardStep(e, i * 2100); // one every 2.1 s: at most 5 inside any 10 s
    assert.equal(s.allowed, true, `restore ${i + 1}`);
    e = s.entry;
  }
  assert.ok(e.times.length <= 5);
});

test('guardStep: exactly at the window edge an old restore no longer counts', () => {
  const e = { times: [0, 1, 2, 3, 4], tripped: false };
  assert.equal(guardStep(e, 9_999).allowed, false, '0 is still inside');
  assert.equal(guardStep(e, 10_000).allowed, true, '0 dropped out');
});

test('guardStep: a fresh entry (new page loaded: the caller deletes the entry) starts from zero', () => {
  const tripped = { times: [1, 2, 3, 4, 5], tripped: true };
  assert.equal(guardStep(tripped, 10).allowed, false);
  assert.equal(guardStep(undefined, 10).allowed, true);
  assert.deepEqual(guardStep(undefined, 10).entry, { times: [10], tripped: false });
});

test('guardStep does not change the entry it is given', () => {
  const e = { times: [1, 2], tripped: false };
  guardStep(e, 3);
  assert.deepEqual(e, { times: [1, 2], tripped: false });
});

// ---- Keeping numbers when a newer copy of the extension takes over ----

test('prefixNumber reads the number of a "[N]" title', () => {
  assert.equal(prefixNumber('[1376] Oferta'), 1376);
  assert.equal(prefixNumber('[3]'), 3);
  assert.equal(prefixNumber('[3]x'), null);
  assert.equal(prefixNumber('[0] x'), null);
  assert.equal(prefixNumber('Oferta [3]'), null);
  assert.equal(prefixNumber(''), null);
  assert.equal(prefixNumber(undefined), null);
});

test('adoptNumbers: tabs keep the numbers they show, the rest continue after the highest', () => {
  const state = { next: 1, tabs: {} };
  adoptNumbers(state, [
    { id: 10, claim: 5 }, { id: 11, claim: null }, { id: 12, claim: 1376 }, { id: 13, claim: 2 },
  ]);
  assert.deepEqual(state.tabs, { 10: 5, 11: 1377, 12: 1376, 13: 2 });
  assert.equal(state.next, 1378);
});

test('adoptNumbers: a number shown by two tabs goes to the first, the second gets a new one', () => {
  const state = { next: 1, tabs: {} };
  adoptNumbers(state, [{ id: 1, claim: 4 }, { id: 2, claim: 4 }]);
  assert.deepEqual(state.tabs, { 1: 4, 2: 5 });
});

test('adoptNumbers: tabs already numbered and their numbers are kept', () => {
  const state = { next: 8, tabs: { 1: 7 } };
  adoptNumbers(state, [{ id: 1, claim: 3 }, { id: 2, claim: 7 }, { id: -1, claim: 9 }, { id: 3, claim: null }]);
  assert.deepEqual(state.tabs, { 1: 7, 2: 8, 3: 9 });
  assert.equal(state.next, 10);
});

test('adoptNumbers: plain start (no claims) numbers in order like before', () => {
  const state = { next: 1, tabs: {} };
  adoptNumbers(state, [{ id: 30, claim: null }, { id: 31, claim: null }]);
  assert.deepEqual(state, { next: 3, tabs: { 30: 1, 31: 2 } });
});

// ---- The keeper keeps Chrome on this plugin version's copy ----

function extDir(root, name) {
  const d = join(root, name, 'extension', 'tab-numbers');
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'manifest.json'), '{}');
  return d;
}
const tn = (id, p, enabled = true) => ({ id, name: 'Tab Numbers (chrome-shared)', version: '1.0.0', path: p, enabled });

test('planTabNumbers: an old copy is swapped for ours, ours alone is left alone', () => {
  const own = '/c/chrome-shared/1.8.2/extension/tab-numbers';
  const old = tn('old', '/c/chrome-shared/1.5.2/extension/tab-numbers');
  const other = { id: 'x', name: 'Something else', path: '/x', enabled: true };
  assert.deepEqual(planTabNumbers([old, other], own), { uninstall: ['old'], load: true, reason: 'other version loaded' });
  assert.deepEqual(planTabNumbers([tn('me', own + '/'), other], own), { uninstall: [], load: false, reason: 'up to date' });
  assert.deepEqual(planTabNumbers([tn('me', own), old], own), { uninstall: ['old'], load: false, reason: 'extra copies' });
});

test('planTabNumbers: none loaded -> load only after the cold-start grace; disabled by the user -> nothing', () => {
  const own = '/c/1.8.2/extension/tab-numbers';
  assert.equal(planTabNumbers([], own).load, false);
  assert.equal(planTabNumbers([], own, { allowColdLoad: true }).load, true);
  assert.deepEqual(planTabNumbers([tn('old', '/c/1.5.2/x', false)], own, { allowColdLoad: true }),
    { uninstall: [], load: false, reason: 'disabled in Chrome' });
  assert.deepEqual(planTabNumbers([tn('me', own, false)], own, { allowColdLoad: true }).load, false);
});

function fakeChrome(extensions, { failLoad = false, failUninstall = false } = {}) {
  const calls = [];
  let n = 0;
  const send = async (method, params) => {
    calls.push([method, params]);
    if (method === 'Extensions.getExtensions') return { extensions: extensions.map((e) => ({ ...e })) };
    if (method === 'Extensions.uninstall') {
      if (failUninstall) throw new Error('refused');
      extensions = extensions.filter((e) => e.id !== params.id);
      return {};
    }
    if (method === 'Extensions.loadUnpacked') {
      if (failLoad && !params.path.includes('1.5.2')) throw new Error('bad manifest');
      const id = `new${++n}`;
      extensions.push(tn(id, params.path));
      return { id };
    }
    throw new Error(`unexpected ${method}`);
  };
  return { send, calls, now: () => extensions };
}

test('syncTabNumbers: old copy out first, ours in after, in incognito too; a second run does nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-tn-'));
  try {
    const old = extDir(root, '1.5.2'), own = extDir(root, '1.8.2');
    const c = fakeChrome([tn('old', old)]);
    const r = await syncTabNumbers(c.send, own);
    assert.equal(r.changed, true);
    assert.deepEqual(r.removed, [old]);
    assert.deepEqual(c.calls.map(([m]) => m), ['Extensions.getExtensions', 'Extensions.uninstall', 'Extensions.loadUnpacked']);
    assert.deepEqual(c.calls[2][1], { path: own, enableInIncognito: true });
    assert.deepEqual(c.now().map((e) => e.path), [own]);
    const again = await syncTabNumbers(c.send, own);
    assert.deepEqual(again, { changed: false, reason: 'up to date', removed: [] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('syncTabNumbers: when ours fails to load, the old copy is loaded back and the error is reported', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-tn-'));
  try {
    const old = extDir(root, '1.5.2'), own = extDir(root, '1.8.2');
    const c = fakeChrome([tn('old', old)], { failLoad: true });
    await assert.rejects(syncTabNumbers(c.send, own), /old copies loaded back/);
    assert.deepEqual(c.now().map((e) => e.path), [old]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('syncTabNumbers: Chrome refusing to uninstall the old copy -> ours is not loaded (never two at once)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-tn-'));
  try {
    const old = extDir(root, '1.5.2'), own = extDir(root, '1.8.2');
    const c = fakeChrome([tn('old', old)], { failUninstall: true });
    await assert.rejects(syncTabNumbers(c.send, own), /refused/);
    assert.equal(c.calls.some(([m]) => m === 'Extensions.loadUnpacked'), false);
    assert.deepEqual(c.now().map((e) => e.path), [old]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('syncTabNumbers: no extension directory in the plugin -> nothing is asked of Chrome', async () => {
  const c = fakeChrome([tn('old', '/x/1.5.2')]);
  const r = await syncTabNumbers(c.send, '/nonexistent/extension/tab-numbers');
  assert.equal(r.changed, false);
  assert.equal(c.calls.length, 0);
});

test('the keeper wires the sync in (on connect and every SYNC_MS, off with CS_TAB_NUMBERS=0)', () => {
  const src = readFileSync(fileURLToPath(new URL('../bin/chrome-download-keeper.mjs', import.meta.url)), 'utf8');
  assert.match(src, /from '\.\.\/lib\/cs-tabnumbers\.mjs'/);
  assert.match(src, /CS_TAB_NUMBERS !== '0'/);
  assert.match(src, /SYNC_MS\) syncExtension\(\)/);
  assert.equal(SYNC_MS, 10_000);
  assert.ok(COLD_START_GRACE_MS >= 10_000, 'longer than the proxy needs to load its copy on a cold start');
});
