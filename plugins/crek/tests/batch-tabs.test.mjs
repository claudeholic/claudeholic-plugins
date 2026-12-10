// SPDX-License-Identifier: GPL-3.0-only
// crek-batch-tabs: a batch opens in one window, in table order, with growing [N]; a tab that lands in
// another window is retried once and otherwise the whole run is undone. A fake browser stands in for
// Chrome: windows, the last active window (where Chrome puts a new tab) and the [N] counter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isSignedInBoard, pauseAfter, tabNumber, parseRows, batchProblems, openBatch, closeTabs,
  batchName, batchArgs, isAnchorPage, openOrderedBatch, closeEmptyBatchWindows,
} from '../assets/crek-batch-tabs.mjs';

function fakeBrowser({ userWindow = 1, steal = new Set(), stealAlways = false, extension = false } = {}) {
  let nextWin = userWindow + 1;
  let nextN = 900;
  let creates = 0;
  const tabs = [{ target_id: 'user-1', tab: 5, window_id: userWindow, title: '[5] the user', url: 'https://example.com/' }];
  const log = [];
  let lastActive = userWindow;
  const d = {
    log,
    tabs,
    async create({ url, newWindow, background }) {
      creates++;
      // `steal`: the user clicks into their own window just before this create (1-based count)
      if (stealAlways || steal.has(creates)) lastActive = userWindow;
      const window_id = newWindow ? nextWin++ : lastActive;
      if (newWindow) lastActive = window_id;
      const t = { target_id: `t${creates}`, tab: ++nextN, window_id, title: `[${nextN}] ${url}`, url };
      tabs.push(t);
      log.push(`create ${url}${newWindow ? ' new-window' : ''}${background ? ' bg' : ''} -> w${window_id}`);
      return t.target_id;
    },
    // the chrome-shared extension: a background tab in the given window, whatever was clicked
    createIn: extension ? async (windowId, url) => {
      creates++;
      if (stealAlways || steal.has(creates)) lastActive = userWindow;
      const t = { target_id: `t${creates}`, tab: ++nextN, window_id: windowId, title: `[${nextN}] ${url}`, url };
      tabs.push(t);
      log.push(`extension ${url} -> w${windowId}`);
      return t.target_id;
    } : undefined,
    async windowOf(id) { return tabs.find((t) => t.target_id === id).window_id; },
    async activate(id) { lastActive = tabs.find((t) => t.target_id === id).window_id; log.push(`activate ${id}`); },
    async close(id) { tabs.splice(tabs.findIndex((t) => t.target_id === id), 1); log.push(`close ${id}`); },
    async waitLoaded() { return true; },
    async tabNumberOf(id) { return tabs.find((t) => t.target_id === id)?.tab ?? null; },
    async sleep(ms) { log.push(`sleep ${ms}`); },
    async pages() { return tabs.map((t) => ({ ...t })); },
  };
  return d;
}

const ROWS = [
  { id: 1, url: 'https://justjoin.it/job-offer/a' },
  { id: 2, url: 'https://www.linkedin.com/jobs/view/1/' },
  { id: 3, url: 'https://nofluffjobs.com/job/b' },
];

test('signed-in boards: LinkedIn and Indeed on any domain, plus --paced-hosts', () => {
  assert.equal(isSignedInBoard('https://www.linkedin.com/jobs/view/1/'), true);
  assert.equal(isSignedInBoard('https://pl.indeed.com/viewjob?jk=1'), true);
  assert.equal(isSignedInBoard('https://uk.indeed.co.uk/job'), true);
  assert.equal(isSignedInBoard('https://justjoin.it/job-offer/a'), false);
  assert.equal(isSignedInBoard('https://notlinkedin.com/x'), false);
  assert.equal(isSignedInBoard('https://jobs.example.org/x', ['linkedin.com', 'example.org']), true);
  assert.equal(isSignedInBoard('not a url'), false);
});

test('pauses: 2–4 s at random after a signed-in board, short otherwise', () => {
  assert.equal(pauseAfter('https://www.linkedin.com/jobs/view/1/', { random: () => 0 }), 2000);
  assert.equal(pauseAfter('https://www.linkedin.com/jobs/view/1/', { random: () => 1 }), 4000);
  assert.equal(pauseAfter('https://justjoin.it/x', { random: () => 1 }), 500);
});

test('tab numbers come from the [N] title prefix only', () => {
  assert.equal(tabNumber('[21] Senior DevOps — justjoin.it'), 21);
  assert.equal(tabNumber('CREK Anchor — do not close'), null);
  assert.equal(tabNumber('[x] y'), null);
  assert.equal(tabNumber(undefined), null);
});

test('rows: table order kept, id optional, only http(s), never empty', () => {
  assert.deepEqual(parseRows([{ id: 5, url: 'https://a.example/x' }, 'https://b.example/', { source_url: 'https://c.example/' }]),
    [{ id: 5, url: 'https://a.example/x' }, { id: null, url: 'https://b.example/' }, { id: null, url: 'https://c.example/' }]);
  assert.throws(() => parseRows([{ id: 1, url: 'javascript:alert(1)' }]), /refusing/);
  assert.throws(() => parseRows([{ id: 1 }]), /no url/);
  assert.throws(() => parseRows([]), /no rows/);
});

test('a batch opens in one new window, in table order, the first tab in front and the rest in the background', async () => {
  const d = fakeBrowser();
  const r = await openBatch(d, ROWS, { pause: (url) => pauseAfter(url, { random: () => 0.5 }) });
  assert.deepEqual(r.tabs.map((t) => [t.pos, t.id, t.tab]), [[1, 1, 901], [2, 2, 902], [3, 3, 903]]);
  assert.notEqual(r.window_id, 1, 'not the user\'s window');
  assert.ok(d.tabs.filter((t) => t.tab > 900).every((t) => t.window_id === r.window_id));
  assert.deepEqual(d.log, [
    'create https://justjoin.it/job-offer/a new-window -> w2',
    'sleep 500',
    'create https://www.linkedin.com/jobs/view/1/ bg -> w2',
    'sleep 3000', // after LinkedIn: the 2–4 s pause of a batch being shown
    'create https://nofluffjobs.com/job/b bg -> w2',
  ]);
  assert.deepEqual(batchProblems(r.tabs.map((t) => t.tab), await d.pages()).problems, []);
});

test('a tab that lands in the user\'s window is closed, the batch window brought forward, the row opened again', async () => {
  const d = fakeBrowser({ steal: new Set([3]) });
  const r = await openBatch(d, ROWS, { pause: () => 0 });
  assert.deepEqual(r.tabs.map((t) => t.id), [1, 2, 3]);
  assert.ok(d.tabs.filter((t) => t.tab > 900).every((t) => t.window_id === r.window_id));
  assert.equal(d.tabs.filter((t) => t.window_id === 1).length, 1, 'nothing left in the user\'s window');
  assert.deepEqual(d.log.filter((l) => /^(close|activate)/.test(l)), ['close t3', 'activate t2', 'activate t1']);
  // [N] still grows along the table (903 was the stray, closed)
  assert.deepEqual(r.tabs.map((t) => t.tab), [901, 902, 904]);
});

test('when the batch window cannot be kept, every tab of the run is closed and the error says so', async () => {
  const d = fakeBrowser({ stealAlways: true });
  await assert.rejects(openBatch(d, ROWS, { pause: () => 0 }), (err) => {
    assert.match(err.message, /row 2 .* outside the batch window/);
    assert.equal(err.closed, 1);
    return true;
  });
  assert.deepEqual(d.tabs.map((t) => t.tab), [5], 'only the user\'s tab is left');
});

test('--append-to: a replacement goes to the end of the batch window', async () => {
  const d = fakeBrowser();
  const r = await openBatch(d, ROWS, { pause: () => 0 });
  const last = r.tabs.at(-1);
  await closeTabs(d, [902]); // row 2 turned out closed
  const a = await openBatch(d, [{ id: 4, url: 'https://theprotocol.it/x' }], {
    appendTo: { targetId: last.target_id, windowId: r.window_id }, pause: () => 0,
  });
  assert.equal(a.window_id, r.window_id);
  assert.deepEqual(batchProblems([901, 903, a.tabs[0].tab], await d.pages()).problems, []);
});

test('check: missing tabs, two windows, the wrong order and other tabs in the window are all named', () => {
  const tabs = [
    { tab: 26, window_id: 1, title: '[26] LinkedIn', url: 'https://www.linkedin.com/jobs/view/1/' },
    { tab: 27, window_id: 1, title: '[27] LinkedIn', url: 'https://www.linkedin.com/jobs/view/2/' },
    { tab: 31, window_id: 1, title: '[31] justjoin', url: 'https://justjoin.it/a' },
    { tab: 5, window_id: 1, title: '[5] the user', url: 'https://example.com/' },
    { tab: null, window_id: 5, title: 'CREK Anchor — do not close', url: 'file:///x/crek-anchor.html' },
    { tab: 40, window_id: 5, title: '[40] nfj', url: 'https://nofluffjobs.com/job/b' },
  ];
  // table order: the justjoin row scored higher than the LinkedIn ones, but was opened after them
  let r = batchProblems([31, 26, 27], tabs);
  assert.ok(r.problems.some((p) => /\[26\] comes after \[31\]/.test(p)), r.problems.join('\n'));
  assert.ok(r.problems.some((p) => /another tab in the batch window: \[5\]/.test(p)));
  r = batchProblems([26, 40, 999], tabs);
  assert.ok(r.problems.includes('no tab [999]'));
  assert.ok(r.problems.some((p) => /spread over 2 windows/.test(p)));
  assert.equal(r.window_id, null);
  r = batchProblems([5, 26, 27, 31], tabs);
  assert.deepEqual(r.problems, []);
});

test('close: by [N] only, never the browser\'s last tab', async () => {
  const d = fakeBrowser();
  let r = await closeTabs(d, [12345]);
  assert.deepEqual(r, { closed: [], missing: [12345], kept: [] });
  r = await closeTabs(d, [5]);
  assert.deepEqual(r, { closed: [], missing: [], kept: [5] });
  assert.equal(d.tabs.length, 1);
});

test('with the chrome-shared extension the later rows go straight into the batch window: no retry, no activation', async () => {
  const d = fakeBrowser({ extension: true, stealAlways: true }); // the user keeps clicking their own window
  const r = await openBatch(d, ROWS, { pause: () => 0 });
  assert.deepEqual(r.tabs.map((t) => t.tab), [901, 902, 903]);
  assert.ok(d.tabs.filter((t) => t.tab > 900).every((t) => t.window_id === r.window_id));
  assert.ok(!d.log.some((l) => /^(activate|close)/.test(l)), d.log.join('\n'));
  assert.deepEqual(d.log.filter((l) => !l.startsWith('sleep')), [
    'create https://justjoin.it/job-offer/a new-window -> w2',
    'extension https://www.linkedin.com/jobs/view/1/ -> w2',
    'extension https://nofluffjobs.com/job/b -> w2',
  ]);
  // --append-to the same way
  const a = await openBatch(d, [{ id: 4, url: 'https://theprotocol.it/x' }], {
    appendTo: { targetId: r.tabs.at(-1).target_id, windowId: r.window_id }, pause: () => 0,
  });
  assert.equal(d.tabs.find((t) => t.target_id === a.tabs[0].target_id).window_id, r.window_id);
  assert.ok(!d.log.some((l) => /^activate/.test(l)));
});

test('when the extension gives no tab, the row falls back to the background tab and its checks', async () => {
  const d = fakeBrowser({ steal: new Set([3]) });
  d.createIn = async () => null;
  const r = await openBatch(d, ROWS, { pause: () => 0 });
  assert.deepEqual(r.tabs.map((t) => t.id), [1, 2, 3]);
  assert.ok(d.tabs.filter((t) => t.tab > 900).every((t) => t.window_id === r.window_id));
  assert.ok(d.log.some((l) => /^activate/.test(l)), 'the old retry still works');
});

// ---------------------------------------------------------------- 1.15: the batch window from chrome-shared

const ANCHOR_URL = 'file:///home/u/.claude/plugins/cache/m/chrome-shared/1.10.0/assets/chrome-shared-anchor.html?anchor=crek-batch-x&owner=crek&role=batch';

test('the batch window is ordered from chrome-shared: CREK\'s, in front, one per batch', () => {
  assert.equal(batchName(new Date(2026, 11, 10, 6, 5, 9), () => 0), '20261210-060509-0000');
  assert.match(batchName(), /^\d{8}-\d{6}-[0-9a-z]{4}$/);
  assert.deepEqual(batchArgs('20261210-060509-abcd'), ['open', '--owner', 'crek', '--role', 'batch', '--name', '20261210-060509-abcd', '--scope', 'browser', '--shared', '--front', '--json']);
  assert.equal(isAnchorPage({ url: ANCHOR_URL }), true);
  assert.equal(isAnchorPage({ url: 'https://evil.example/chrome-shared-anchor.html' }), false);
  assert.equal(isAnchorPage({ url: 'https://justjoin.it/' }), false);
});

test('a new batch: the rows after chrome-shared\'s anchor, in order, the first posting in front', async () => {
  const d = fakeBrowser({ extension: true });
  const anchor = { target_id: 'anchor', tab: 899, window_id: 7, title: '[899] chrome-shared window crek-batch-x — crek', url: ANCHOR_URL };
  const r = await openOrderedBatch(d, ROWS, {
    order: async () => { d.tabs.push(anchor); return { anchor: 'crek-batch-x', anchor_target_id: 'anchor', window_id: 7, anchor_tab: 899 }; },
    closeWindow: async () => assert.fail('nothing to undo'),
    pause: () => 0,
  });
  assert.equal(r.window_id, 7);
  assert.equal(r.anchor, 'crek-batch-x');
  assert.deepEqual(r.tabs.map((t) => t.window_id ?? d.tabs.find((x) => x.target_id === t.target_id).window_id), [7, 7, 7]);
  assert.equal(d.log.at(-1), `activate ${r.tabs[0].target_id}`, 'the first posting is brought to the front');
  // check: the anchor belongs to the window, nothing else does.
  assert.deepEqual(batchProblems(r.tabs.map((t) => t.tab), (await d.pages()).map((p) => ({ ...p, anchor: isAnchorPage(p) }))).problems, []);
  d.tabs.push({ target_id: 'stray', tab: 999, window_id: 7, title: '[999] stray', url: 'https://x.example/' });
  assert.match(batchProblems(r.tabs.map((t) => t.tab), await d.pages()).problems.join(), /another tab in the batch window: \[999\]/);
});

test('a new batch that cannot be kept in its window: the whole window goes again', async () => {
  const d = fakeBrowser({ stealAlways: true });
  const closed = [];
  await assert.rejects(openOrderedBatch(d, ROWS, {
    order: async () => { d.tabs.push({ target_id: 'anchor', tab: 899, window_id: 7, title: 'a', url: ANCHOR_URL }); return { anchor: 'crek-batch-x', anchor_target_id: 'anchor', window_id: 7 }; },
    closeWindow: async (id) => { closed.push(id); },
    pause: () => 0,
  }), /kept opening outside/);
  assert.deepEqual(closed, ['crek-batch-x']);
});

test('empty batch windows of this session are closed; the new one, busy ones and other windows never', async () => {
  const asked = [];
  const out = await closeEmptyBatchWindows({
    list: async () => [
      { id: 'crek-batch-old', role: 'batch', tabs: 0 },
      { id: 'crek-batch-busy', role: 'batch', tabs: 3 },
      { id: 'crek-batch-new', role: 'batch', tabs: 0 },
      { id: 'crek-work', role: 'work', tabs: 0 },
    ],
    close: async (id) => { asked.push(id); return true; },
    keep: 'crek-batch-new',
  });
  assert.deepEqual(out, ['crek-batch-old']);
  assert.deepEqual(asked, ['crek-batch-old']);
});
