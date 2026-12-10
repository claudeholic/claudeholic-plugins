// SPDX-License-Identifier: GPL-3.0-only
// Tab Numbers extension, background title check: when a title lacks the tab's own "[N]", what
// the background writes, which pages it may touch, and the guard (5 restores per tab in 10 s,
// then nothing until the tab loads a new page).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RESTORE_LIMIT, RESTORE_WINDOW_MS, guardStep, hasOwnPrefix, isRestorableUrl, restoredTitle, stripPrefix,
} from '../extension/tab-numbers/title-guard.js';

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
