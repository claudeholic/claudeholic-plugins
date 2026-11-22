// SPDX-License-Identifier: GPL-3.0-only
// crek-posting-text: the gates before a copy is kept, the intermediate files, store / prune, and the
// rule that a row's posting text is never overwritten (same → nothing, different → a separate
// posting). A fake browser (pages built from invented fixtures, evaluated on the fake DOM) records
// every CDP method sent: --tabs pages get Runtime.evaluate and nothing else, LinkedIn is never
// navigated to. A fake pipe stands in for the database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, statSync, writeFileSync, utimesSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseTabs, parseIds, parseAge, parseUrlList, boardFor, postingFor, titleWords, titleInText, cleanTitle, gate,
  coverage, buildRecord, filePath, writeRecord, readRecords, recordsForRow, applyText, prune, captureTabs,
  captureUrls, storeIds, parseArgs, main, UsageError, MIN_CHARS, LINKEDIN_SKIPPED, auditCopies,
} from '../assets/crek-posting-text.mjs';
import { postingKey, TRUNCATION_MARK, POSTING_TEXT_LIMIT } from '../assets/crek-posting-format.mjs';
import { pageEnv, evaluateIn } from './fixtures/mini-dom.mjs';

const BOARDS = JSON.parse(readFileSync(fileURLToPath(new URL('../assets/boards.json', import.meta.url)), 'utf8')).boards;
const fixture = (name) => readFileSync(fileURLToPath(new URL(`./fixtures/postings/${name}.html`, import.meta.url)), 'utf8');
const tmp = () => mkdtempSync(join(tmpdir(), 'crek-posting-'));
const [maj, min] = process.versions.node.split('.').map(Number);
const hasSqlite = maj > 22 || (maj === 22 && min >= 13);

const LI_URL = 'https://www.linkedin.com/jobs/view/4000000001/';
const JJ_URL = 'https://justjoin.it/job-offer/northwind-traders-senior-go-engineer-warszawa-go';
const NFJ_URL = 'https://nofluffjobs.com/pl/job/cloud-architect-tailspin-toys-remote';
const AW_URL = 'https://adventure-works.example/jobs/sre';

const LONG_BODY = '<p>Northwind Traders runs forty warehouses and needs another engineer for the routing platform, which plans every delivery of the day.</p>'
  + '<ul><li>Design services in Go and PostgreSQL</li><li>Own the deployment pipeline end to end</li><li>Review the work of two junior engineers</li></ul>'
  + '<p>We pay 20 000 – 26 000 PLN on B2B and work remotely with one meeting a month in Warszawa.</p>';
const page = (title, body = LONG_BODY) => `<html><head><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;

/** A browser of fake tabs: [{n, url, html, status}], plus pages behind URLs for --urls. */
function fakeBrowser(tabs = [], { web = {} } = {}) {
  const sent = [];
  const opened = [];
  const closed = [];
  const sleeps = [];
  const attachTo = (getEnv, label) => ({
    async send(method, params = {}) {
      sent.push({ page: label(), method, url: params.url });
      if (method !== 'Runtime.evaluate') throw new Error(`unexpected ${method}`);
      return { result: { value: JSON.parse(JSON.stringify(evaluateIn(getEnv(), params.expression) ?? null)) } };
    },
    async evaluate(expression) { return (await this.send('Runtime.evaluate', { expression })).result.value; },
    close() {},
  });
  return {
    sent, opened, closed, sleeps,
    async pages() {
      return tabs.map((t, i) => ({ id: `p${i}`, type: 'page', title: `[${t.n}] ${t.title ?? 'posting'}`, url: t.url, webSocketDebuggerUrl: `ws://fake/p${i}` }));
    },
    async attach(target) {
      const t = tabs[Number(target.id.slice(1))];
      const env = pageEnv(t.html, t.url, { status: t.status ?? 200 });
      return attachTo(() => env, () => `[${t.n}]`);
    },
    async openTab() {
      const id = `own${opened.length + 1}`;
      opened.push(id);
      const state = { env: pageEnv('<html><body></body></html>', 'about:blank'.replace('about:blank', 'https://blank.example/')) };
      const p = attachTo(() => state.env, () => id);
      p.state = state;
      return { id, page: p };
    },
    async goto(p, url) {
      sent.push({ page: 'own', method: 'Page.navigate', url });
      const w = web[url];
      if (!w) throw new Error(`net::ERR_NAME_NOT_RESOLVED ${url}`);
      p.state.env = pageEnv(w.html, w.finalUrl ?? url, { status: w.status ?? 200 });
    },
    async closeTab(id) { closed.push(id); },
    async sleep(ms) { sleeps.push(ms); },
  };
}

function fakePipe(rows) {
  const updates = [];
  return {
    updates,
    rows,
    async getJob(id, { postingText = false } = {}) {
      const r = rows.find((x) => x.id === Number(id));
      if (!r) return null;
      const copy = { ...r };
      if (!postingText) delete copy.posting_text;
      return copy;
    },
    async updateJob(id, data) {
      const r = rows.find((x) => x.id === Number(id));
      if (!r) return false;
      Object.assign(r, data);
      updates.push([Number(id), data]);
      return true;
    },
    async close() {},
  };
}

const ctxFor = (dir, pipe = null, extra = {}) => ({ boards: BOARDS, config: null, dir, pipe, force: false, now: () => new Date('2026-11-21T10:00:00Z'), ...extra });

// ---------------------------------------------------------------- pure helpers

test('arguments: tabs with optional ids, ids, ages, URL lists', () => {
  assert.deepEqual(parseTabs('812, 813=1234'), [{ tab: 812, id: null }, { tab: 813, id: 1234 }]);
  assert.throws(() => parseTabs('812=x'), UsageError);
  assert.throws(() => parseTabs(''), UsageError);
  assert.deepEqual(parseIds('1,2 3'), [1, 2, 3]);
  assert.throws(() => parseIds('1,a'), UsageError);
  assert.equal(parseAge('14d'), 14 * 86400000);
  assert.equal(parseAge('36h'), 36 * 3600000);
  assert.equal(parseAge('7'), 7 * 86400000);
  assert.throws(() => parseAge('soon'), UsageError);
  assert.deepEqual(parseUrlList([{ id: 5, url: 'https://a.example/1' }, { id: '6', source_url: 'https://b.example/2', title: 'T' }, 'https://c.example/3', { id: 7 }]), [
    { id: 5, url: 'https://a.example/1', title: null }, { id: 6, url: 'https://b.example/2', title: 'T' }, { id: null, url: 'https://c.example/3', title: null },
  ]);
});

test('the CLI arguments: one of --tabs / --urls, store needs --ids, --scan only with --urls', () => {
  assert.equal(parseArgs(['capture', '--tabs', '1=2', '--json', '--force']).force, true);
  assert.equal(parseArgs(['capture', '--urls', '-', '--scan', 'crek-scan-20261121-0900']).scan, 'crek-scan-20261121-0900');
  for (const bad of [['capture'], ['capture', '--tabs', '1', '--urls', 'x'], ['store'], ['store', '--ids', '1', '--tabs', '2'],
    ['capture', '--tabs', '1', '--scan', 'crek-scan-x'], ['capture', '--urls', 'f', '--scan', '../x'], ['capture', '--urls', 'f', '--delay', '-1'],
    ['prune', '--older-than', 'later'], ['wipe'], ['capture', '--tabs']]) {
    assert.throws(() => parseArgs(bad), UsageError, bad.join(' '));
  }
});

test('boards: by site, with the config override of the posting block', () => {
  assert.equal(boardFor('https://www.pracuj.pl/praca/x,oferta,1', BOARDS).key, 'pracuj_pl');
  assert.equal(boardFor('https://www.linkedin.com/jobs/view/1/', BOARDS).key, 'linkedin');
  assert.equal(boardFor(JJ_URL, BOARDS).key, 'justjoin');
  assert.equal(boardFor('https://careers.fabrikam.example/1', BOARDS), null);
  assert.equal(boardFor('not a url', BOARDS), null);
  const b = boardFor(JJ_URL, BOARDS);
  assert.deepEqual(postingFor(b, { boards: { override: { justjoin: { posting: { selector: ['main article'] } } } } }).selector, ['main article']);
  assert.deepEqual(postingFor(null, {}), {});
});

test('titles: the [N] prefix and the board tail go, filler words do not count, Polish endings match', () => {
  assert.equal(cleanTitle('[812] Platform Engineer | Contoso | LinkedIn'), 'Platform Engineer');
  assert.equal(cleanTitle('Senior Go Engineer - Northwind Traders - justjoin.it'), 'Senior Go Engineer - Northwind Traders');
  assert.deepEqual(titleWords('Senior DevOps Engineer (k/m/n)'), ['devops', 'engineer']);
  assert.equal(titleInText('Inżynier DevOps', 'Szukamy inżyniera do zespołu'), true);
  assert.equal(titleInText('Platform Engineer', 'Accept all cookies'), false);
  assert.equal(titleInText('Senior (k/m/n)', 'anything'), true, 'nothing to check');
});

// ---------------------------------------------------------------- gates

const seenOf = (over = {}) => ({
  url: JJ_URL, status: 200, title: 'Senior Go Engineer', h1: 'Senior Go Engineer', urls: [], page_text: 'Senior Go Engineer ...',
  method: 'selector', selector: 'x', text: `## Senior Go Engineer\n\n${'Go and PostgreSQL every day. '.repeat(15)}`, jsonld: null,
  collapsed: false, warnings: [], ...over,
});

test('gates: closed, login wall, CAPTCHA, no container, collapsed, too short, wrong part of the page', () => {
  const r = (over, title = 'Senior Go Engineer') => gate(seenOf(over), seenOf(over).text, title)?.code ?? null;
  assert.equal(r({}), null);
  assert.equal(r({ url: 'https://theprotocol.it/szczegoly/praca/x', page_text: 'Oferta wygasła' }), 'closed');
  assert.equal(r({ status: 404 }), 'closed');
  assert.equal(r({ url: 'https://www.linkedin.com/authwall?trk=x' }), 'login');
  assert.equal(r({ url: LI_URL, page_text: 'Sign in to see more jobs' }), 'login');
  assert.equal(r({ title: 'Just a moment...' }), 'captcha');
  assert.equal(r({ page_text: 'Verify you are human by completing the action below.' }), 'captcha');
  assert.equal(r({ method: null, text: '' }), 'no_container');
  assert.equal(r({ url: LI_URL, method: 'linkedin', collapsed: true }), 'collapsed');
  assert.equal(r({ text: 'Senior Go Engineer. Apply now.' }), 'short');
  assert.equal(r({ text: 'Cookies. '.repeat(60) }), 'title');
  assert.equal(r({ text: 'Cookies. '.repeat(60) }, null), null, 'no title known: the title gate is off');
  // the reasons say what to do
  assert.match(gate(seenOf({ collapsed: true, method: 'linkedin' }), seenOf().text, null).reason, /See more/);
  assert.match(gate(seenOf({ text: 'x' }), 'x', null).reason, new RegExp(`at least ${MIN_CHARS}`));
});

test('a record: normalised text, key, method, the page\'s other addresses; HTML refused; the limit marked', () => {
  const built = buildRecord(seenOf({ urls: ['https://justjoin.it/job-offer/canonical'] }), { url: `${JJ_URL}?utm_source=x`, tab: 7, board: { key: 'justjoin' } });
  assert.equal(built.ok, true);
  const rec = built.record;
  assert.equal(rec.format, 'crek-posting-text/1');
  assert.equal(rec.board, 'justjoin');
  assert.equal(rec.tab, 7);
  assert.equal(rec.key, postingKey(rec.text));
  assert.equal(rec.chars, rec.text.length);
  assert.equal(rec.truncated, false);
  assert.deepEqual(rec.urls, [`${JJ_URL}?utm_source=x`, JJ_URL, 'https://justjoin.it/job-offer/canonical']);
  assert.ok(!rec.text.endsWith(' '));

  const html = buildRecord(seenOf({ text: '<div><p>Senior Go Engineer</p></div>' }));
  assert.deepEqual([html.ok, html.code], [false, 'html']);

  const big = buildRecord(seenOf({ text: `## Senior Go Engineer\n\n${'word '.repeat(30000)}` }));
  assert.equal(big.record.truncated, true);
  assert.ok(big.record.text.endsWith(TRUNCATION_MARK));
  assert.ok(big.record.text.length <= POSTING_TEXT_LIMIT);
});

test('a record from a selector that covers little of the JSON-LD description is kept with a warning; the heuristic always warns', () => {
  const jsonld = { title: 'Senior Go Engineer', text: 'A completely different description of the job that the selector did not catch at all, '.repeat(5) };
  const w = buildRecord(seenOf({ jsonld })).record.warnings;
  assert.match(w.join(), /JSON-LD description .* stale/);
  assert.equal(coverage('one two three four five six', 'zero one two three four five six seven'), 1);
  assert.match(buildRecord(seenOf({ method: 'heuristic' })).record.warnings.join(), /heuristic/);
});

// ---------------------------------------------------------------- files

test('intermediate files: sha1 of the canonical URL, mode 0600 in a 0700 directory, read back, matched to rows by URL', () => {
  const base = tmp();
  const dir = join(base, 'crek-postings');
  try {
    assert.equal(filePath(dir, `${JJ_URL}?utm_source=feed`), filePath(dir, `${JJ_URL}/`), 'tracking and the trailing slash do not matter');
    const rec = buildRecord(seenOf({ urls: [NFJ_URL.replace('-remote', '-warszawa')] }), { url: NFJ_URL }).record;
    const path = writeRecord(dir, rec);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.match(path, /[0-9a-f]{40}\.json$/);
    writeFileSync(join(dir, `${'a'.repeat(40)}.json`), '{"half":');
    const all = readRecords(dir);
    assert.equal(all.length, 1, 'a broken file is skipped');
    assert.equal(recordsForRow({ source_url: `${JJ_URL}?utm_campaign=x` }, all).length, 1, 'by the page URL');
    assert.equal(recordsForRow({ source_url: 'https://other.example/', apply_url: NFJ_URL.replace('-remote', '-warszawa') }, all).length, 1, 'by another city page');
    assert.equal(recordsForRow({ source_url: 'https://other.example/' }, all).length, 0);
    assert.equal(recordsForRow({}, all).length, 0);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('prune: only old CREK files go', () => {
  const dir = tmp();
  try {
    const old = join(dir, `${'b'.repeat(40)}.json`);
    const fresh = join(dir, `${'c'.repeat(40)}.json`);
    const foreign = join(dir, 'notes.json');
    for (const f of [old, fresh, foreign]) writeFileSync(f, '{}');
    const past = (Date.now() - 20 * 86400000) / 1000;
    utimesSync(old, past, past);
    utimesSync(foreign, past, past);
    assert.deepEqual(prune(dir, parseAge('14d')), { deleted: 1, kept: 1 });
    assert.deepEqual(readdirSync(dir).sort(), [`${'c'.repeat(40)}.json`, 'notes.json']);
    assert.deepEqual(prune(join(dir, 'missing'), 1), { deleted: 0, kept: 0 });
    // the row copies a scan wrote for the comparing agent go too
    const row = join(dir, 'row-812.txt');
    writeFileSync(row, 'text');
    utimesSync(row, past, past);
    assert.equal(prune(dir, parseAge('14d')).deleted, 1);
    assert.ok(!readdirSync(dir).includes('row-812.txt'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- the never-overwrite rule

test('a row with posting_text: the same text (formatting aside) is "same", another text is "different", --force overwrites', async () => {
  const pipe = fakePipe([{ id: 1, posting_text: 'Go and **PostgreSQL**' }, { id: 2, posting_text: null }]);
  assert.deepEqual((await applyText(pipe, await pipe.getJob(1, { postingText: true }), 'Go and PostgreSQL')).status, 'same');
  const diff = await applyText(pipe, await pipe.getJob(1, { postingText: true }), 'Rust and Kafka');
  assert.equal(diff.status, 'different');
  assert.equal(diff.existing_key, postingKey('Go and PostgreSQL'));
  assert.equal(diff.key, postingKey('Rust and Kafka'));
  assert.deepEqual(pipe.updates, [], 'nothing written');
  assert.equal((await applyText(pipe, await pipe.getJob(2, { postingText: true }), 'New text')).status, 'stored');
  const forced = await applyText(pipe, await pipe.getJob(1, { postingText: true }), 'Rust and Kafka', { force: true });
  assert.deepEqual([forced.status, forced.replaced], ['stored', true]);
  assert.equal(pipe.rows[0].posting_text, 'Rust and Kafka');
});

// ---------------------------------------------------------------- capture --tabs

test('capture --tabs: read only — one Runtime.evaluate per tab, never a navigation or an Input event, LinkedIn included', async () => {
  const dir = tmp();
  try {
    const d = fakeBrowser([
      { n: 812, url: LI_URL, html: fixture('linkedin'), title: 'Platform Engineer | Contoso | LinkedIn' },
      { n: 813, url: JJ_URL, html: fixture('justjoin') },
      { n: 814, url: AW_URL, html: fixture('heuristic') },
    ]);
    const pipe = fakePipe([{ id: 50, title: 'Platform Engineer', source_url: LI_URL, posting_text: null }]);
    const res = await captureTabs(d, parseTabs('812=50,813,814,999'), ctxFor(dir, pipe));
    assert.deepEqual(d.sent.map((s) => s.method), ['Runtime.evaluate', 'Runtime.evaluate', 'Runtime.evaluate']);
    assert.ok(d.sent.every((s) => !/^(Page\.|Input\.|DOM\.|Emulation\.)/.test(s.method)));

    const [li, jj, aw, none] = res;
    assert.deepEqual([li.status, li.method, li.board, li.id], ['stored', 'linkedin', 'linkedin', 50]);
    assert.deepEqual(pipe.rows[0].posting_text.split('\n').slice(0, 2), ['## Platform Engineer', 'Contoso']);
    assert.equal(li.key, postingKey(pipe.rows[0].posting_text));
    assert.deepEqual([jj.status, jj.method, jj.board], ['file', 'selector', 'justjoin']);
    assert.equal(JSON.parse(readFileSync(jj.path, 'utf8')).text.split('\n')[0], '## Senior Go Engineer');
    assert.deepEqual([aw.status, aw.method], ['file', 'heuristic']);
    assert.match(aw.warnings.join(), /heuristic/);
    assert.deepEqual([none.status, none.reason], ['error', 'no tab [999]']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('capture --tabs: refusals are reported, nothing is written; a different text for a row with a copy waits in a file', async () => {
  const dir = tmp();
  try {
    const d = fakeBrowser([
      { n: 1, url: 'https://theprotocol.it/szczegoly/praca/x', html: page('OpenShift Architect', '<p>Oferta wygasła</p>') },
      { n: 2, url: LI_URL, html: fixture('linkedin').replace('<button>See less</button>', '<button>… more</button>') },
      { n: 3, url: 'https://shop.example/careers/1', html: '<html><head><title>Just a moment...</title></head><body><p>Checking your browser</p></body></html>' },
      { n: 4, url: JJ_URL, html: fixture('justjoin') },
      { n: 5, url: JJ_URL, html: fixture('justjoin') },
    ]);
    const pipe = fakePipe([
      { id: 60, title: 'Senior Go Engineer', source_url: JJ_URL, posting_text: 'An older, different posting about Rust.' },
      { id: 61, title: 'Senior Go Engineer', source_url: JJ_URL, posting_text: null },
    ]);
    const first = await captureTabs(d, parseTabs('1,2,3,5=61'), ctxFor(dir, pipe));
    assert.deepEqual(first.map((r) => [r.status, r.code ?? null]), [['refused', 'closed'], ['refused', 'collapsed'], ['refused', 'captcha'], ['stored', null]]);
    assert.equal(readdirSync(dir).length, 0, 'no file for a refusal');

    const res = await captureTabs(d, parseTabs('4=60,5=61'), ctxFor(dir, pipe));
    const [diff, same] = res;
    assert.equal(diff.status, 'different');
    assert.equal(diff.existing_key, postingKey('An older, different posting about Rust.'));
    assert.match(diff.reason, /separate posting .* store --ids <new id>/);
    assert.ok(existsSync(diff.path), 'the copy waits for the new row');
    assert.equal(same.status, 'same');
    assert.equal(pipe.rows[0].posting_text, 'An older, different posting about Rust.', 'never overwritten');
    assert.equal(pipe.updates.length, 1, 'only the first store of row 61');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- capture --urls

test('capture --urls: one tab of its own, paced, closed at the end; LinkedIn never opened; rows with a copy skipped', async () => {
  const dir = tmp();
  try {
    const d = fakeBrowser([], {
      web: {
        [JJ_URL]: { html: fixture('justjoin') },
        [NFJ_URL]: { html: fixture('nofluffjobs') },
        'https://short.example/a': { html: page('Senior Go Engineer', '<p>Hi.</p>') },
      },
    });
    const pipe = fakePipe([
      { id: 70, title: 'Senior Go Engineer', source_url: JJ_URL, posting_text: null },
      { id: 71, title: 'Cloud Architect', source_url: NFJ_URL, posting_text: 'kept' },
    ]);
    const items = parseUrlList([
      { id: 70, url: JJ_URL }, { id: 71, url: NFJ_URL }, { id: 72, source_url: LI_URL },
      'https://short.example/a', 'javascript:alert(1)', { url: 'https://gone.example/' }, NFJ_URL,
    ]);
    const res = await captureUrls(d, items, ctxFor(dir, pipe, { delay: 1000, random: () => 0.5 }));
    assert.deepEqual(res.map((r) => r.status), ['stored', 'skipped', 'skipped', 'refused', 'error', 'error', 'file']);
    assert.equal(res[2].reason, LINKEDIN_SKIPPED);
    assert.match(res[1].reason, /already has posting_text/);
    assert.equal(res[3].code, 'short');
    const navigated = d.sent.filter((s) => s.method === 'Page.navigate').map((s) => s.url);
    assert.deepEqual(navigated, [JJ_URL, 'https://short.example/a', 'https://gone.example/', NFJ_URL]);
    assert.ok(!navigated.some((u) => /linkedin/.test(u)));
    assert.deepEqual(d.opened, ['own1'], 'one tab');
    assert.deepEqual(d.closed, ['own1'], 'closed at the end');
    assert.deepEqual(d.sleeps, [1250, 1250, 1250], 'a pause before every page but the first');
    assert.ok(res.every((r) => !('title' in r)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('capture --urls: nothing to open opens no tab; a redirect to LinkedIn is not read', async () => {
  const d = fakeBrowser([], { web: { 'https://go.example/r': { html: fixture('linkedin'), finalUrl: LI_URL } } });
  const dir = tmp();
  try {
    assert.deepEqual((await captureUrls(d, parseUrlList([LI_URL]), ctxFor(dir))).map((r) => r.status), ['skipped']);
    assert.deepEqual(d.opened, []);
    const r = await captureUrls(d, parseUrlList(['https://go.example/r']), ctxFor(dir));
    assert.equal(r[0].status, 'skipped');
    assert.match(r[0].reason, /redirected to LinkedIn/);
    assert.equal(d.sent.filter((s) => s.method === 'Runtime.evaluate').length, 1, 'only location.href was read');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- store

test('store --ids: files go into rows by canonical URL and are deleted; a different text stays in its file; no file is "missing"', async () => {
  const dir = tmp();
  try {
    const recA = buildRecord(seenOf(), { url: `${JJ_URL}?utm_source=newsletter` }).record;
    const recB = buildRecord(seenOf({ url: NFJ_URL, title: 'Cloud Architect', h1: 'Cloud Architect',
      text: `## Cloud Architect\n\n${'AWS landing zones and Terraform. '.repeat(12)}`, urls: [NFJ_URL.replace('-remote', '-poznan')] })).record;
    const pathA = writeRecord(dir, recA);
    const pathB = writeRecord(dir, recB);
    const pipe = fakePipe([
      { id: 80, title: 'Senior Go Engineer', source_url: `${JJ_URL}/`, posting_text: null },
      { id: 81, title: 'Cloud Architect', source_url: NFJ_URL.replace('-remote', '-poznan'), posting_text: 'Another posting text entirely.' },
      { id: 82, title: 'Nothing captured', source_url: 'https://none.example/', posting_text: null },
    ]);
    const res = await storeIds(pipe, [80, 81, 82, 83], ctxFor(dir, pipe));
    assert.deepEqual(res.map((r) => r.status), ['stored', 'different', 'missing', 'error']);
    assert.equal(pipe.rows[0].posting_text, recA.text);
    assert.ok(!existsSync(pathA), 'stored → deleted');
    assert.ok(existsSync(pathB), 'different → kept for the new row');
    assert.equal(res[1].path, pathB);
    assert.equal(pipe.rows[1].posting_text, 'Another posting text entirely.');

    // the session records the separate posting as a new row and stores into it
    pipe.rows.push({ id: 90, title: 'Cloud Architect', source_url: NFJ_URL, posting_text: null });
    const next = await storeIds(pipe, [90], ctxFor(dir, pipe));
    assert.deepEqual(next.map((r) => r.status), ['stored']);
    assert.ok(!existsSync(pathB));

    // a repeat of the same text is "same" and the file goes
    writeRecord(dir, recA);
    assert.deepEqual((await storeIds(pipe, [80], ctxFor(dir, pipe))).map((r) => r.status), ['same']);
    assert.equal(readdirSync(dir).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('store --ids --force overwrites (only on the user\'s word)', async () => {
  const dir = tmp();
  try {
    const rec = buildRecord(seenOf(), { url: JJ_URL }).record;
    writeRecord(dir, rec);
    const pipe = fakePipe([{ id: 1, title: 'Senior Go Engineer', source_url: JJ_URL, posting_text: 'Old text.' }]);
    const [r] = await storeIds(pipe, [1], ctxFor(dir, pipe, { force: true }));
    assert.deepEqual([r.status, r.replaced], ['stored', true]);
    assert.equal(pipe.rows[0].posting_text, rec.text);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- the CLI

test('CLI: usage errors exit 2 before any browser or database is contacted', async () => {
  const err = [];
  const d = fakeBrowser();
  for (const argv of [[], ['capture'], ['capture', '--tabs', 'x'], ['store', '--dir', '/nonexistent'], ['prune', '--older-than', 'x']]) {
    assert.equal(await main(argv, { driver: d, stderr: (s) => err.push(s), stdout: () => {} }), 2, argv.join(' '));
  }
  assert.equal(await main(['capture', '--tabs', '1'], { driver: d, stderr: (s) => err.push(s), stdout: () => {} }), 2, 'no --config, no --dir');
  assert.deepEqual(d.sent, []);
  assert.match(err.join('\n'), /usage: node crek-posting-text\.mjs capture --tabs/);
});

test('CLI: --json output, exit 0 with refusals, exit 1 when a database write fails', async () => {
  const dir = tmp();
  try {
    const d = fakeBrowser([
      { n: 1, url: JJ_URL, html: fixture('justjoin') },
      { n: 2, url: 'https://theprotocol.it/szczegoly/praca/x', html: page('OpenShift Architect', '<p>Oferta wygasła</p>') },
    ]);
    const out = [];
    const code = await main(['capture', '--tabs', '1,2', '--dir', dir, '--json'], { driver: d, stdout: (s) => out.push(s), stderr: () => {} });
    assert.equal(code, 0);
    const res = JSON.parse(out.join('\n'));
    assert.deepEqual(res.map((r) => r.status), ['file', 'refused']);
    for (const k of ['tab', 'id', 'url', 'board', 'status', 'method', 'selector', 'chars', 'truncated', 'key', 'path', 'warnings']) {
      assert.ok(k in res[0], k);
    }
    assert.match(res[1].reason, /^closed: /);

    const lines = [];
    await main(['capture', '--tabs', '1', '--dir', dir], { driver: d, stdout: (s) => lines.push(s), stderr: () => {} });
    assert.match(lines[0], /^\[1\] \| file \| selector \(div:has.*\) \| \d+ chars \| key [0-9a-f]{12} \| .*\.json \| https:\/\/justjoin\.it/);

    const broken = fakePipe([{ id: 5, title: 'Senior Go Engineer', source_url: JJ_URL, posting_text: null }]);
    broken.updateJob = async () => { throw new Error('the database has no posting_text column — run init'); };
    const out2 = [];
    assert.equal(await main(['capture', '--tabs', '1=5', '--dir', dir], { driver: d, pipe: broken, stdout: (s) => out2.push(s), stderr: () => {} }), 1);
    assert.match(out2.join('\n'), /error .* posting_text column/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI: the default directory is <config dir>/tmp/crek-postings; prune reports what it did', async () => {
  const base = tmp();
  try {
    const config = join(base, 'crek.config.json');
    writeFileSync(config, JSON.stringify({ db: { backend: 'sqlite', path_or_url: 'jobs.sqlite' } }));
    const d = fakeBrowser([{ n: 3, url: JJ_URL, html: fixture('justjoin') }]);
    const out = [];
    assert.equal(await main(['capture', '--tabs', '3', '--config', config, '--json'], { driver: d, stdout: (s) => out.push(s), stderr: () => {} }), 0);
    const [r] = JSON.parse(out.join(''));
    assert.ok(r.path.startsWith(join(base, 'tmp', 'crek-postings')), r.path);
    const p = [];
    assert.equal(await main(['prune', '--config', config, '--older-than', '1d', '--json'], { stdout: (s) => p.push(s), stderr: () => {} }), 0);
    assert.deepEqual(JSON.parse(p.join('')), { dir: join(base, 'tmp', 'crek-postings'), deleted: 0, kept: 1 });
  } finally { rmSync(base, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- redirects (crek-landing.mjs)

const TP_UUID = '01000000-aaaa-bbbb-cccc-08df00000002';
const TP_OLD = `https://theprotocol.it/szczegoly/praca/senior-go-engineer-warszawa,oferta,${TP_UUID}`;
const TP_NEW = `https://theprotocol.it/praca/senior-go-engineer-warszawa,oferta,${TP_UUID}?s=-42`;
// A board's home page after an expired posting: its menu even names "Go" and "Engineer".
const HOME = page('Znajdź pracę w branży IT', '<p><b>Dodaj ogłoszenie</b></p><p><b>Najpopularniejsze specjalizacje:</b> backend, frontend, devOps, Go, Senior Engineer, security, QA/testing, helpdesk, IT admin, data analytics, big data, UX/UI, project management, AI/ML, fullstack, game dev, mobile, embedded, architect.</p>'
  + '<ul><li>Senior Go Engineer — Warszawa</li><li>Platform Engineer — Kraków</li><li>Data Engineer — Gdańsk</li><li>Cloud Engineer — Wrocław</li></ul>'
  + '<p>Tysiące ofert pracy w IT w jednym miejscu: wybierz technologię, tryb pracy, lokalizację i zarobki, a my pokażemy oferty dla ciebie.</p>');

test('capture --urls: a redirect to the home page, a list or an error page is refused (even --keep-closed), the final URL as proof; a canonical hop is kept', async () => {
  const dir = tmp();
  try {
    const d = fakeBrowser([], {
      web: {
        [TP_OLD]: { html: page('Senior Go Engineer'), finalUrl: TP_NEW },
        'https://theprotocol.it/szczegoly/praca/gone,oferta,01000000-aaaa-bbbb-cccc-08df00000003': { html: HOME, finalUrl: 'https://theprotocol.it/' },
        'https://job-boards.greenhouse.io/northwind/jobs/8000000001': { html: page('Senior Go Engineer'), finalUrl: 'https://job-boards.greenhouse.io/northwind?error=true' },
        'http://short.test/abc123x': { html: page('Senior Go Engineer'), finalUrl: 'https://job-boards.greenhouse.io/northwind/jobs/6200000001' },
      },
    });
    const pipe = fakePipe([
      { id: 80, title: 'Senior Go Engineer', source_url: TP_OLD, posting_text: null },
      { id: 81, title: 'Senior Go Engineer', source_url: 'https://theprotocol.it/szczegoly/praca/gone,oferta,01000000-aaaa-bbbb-cccc-08df00000003', posting_text: null },
      { id: 82, title: 'Senior Go Engineer', source_url: 'https://job-boards.greenhouse.io/northwind/jobs/8000000001', posting_text: null },
      { id: 83, title: 'Senior Go Engineer', source_url: 'http://short.test/abc123x', posting_text: null },
    ]);
    const res = await captureUrls(d, parseUrlList(pipe.rows.map((r) => ({ ...r }))), ctxFor(dir, pipe, { delay: 0, keepClosed: true }));
    assert.deepEqual(res.map((r) => [r.id, r.status, r.code ?? null]), [[80, 'stored', null], [81, 'refused', 'redirected'], [82, 'refused', 'redirected'], [83, 'stored', null]]);
    assert.equal(res[1].final_url, 'https://theprotocol.it/');
    assert.match(res[1].reason, /^closed: redirected to the home page \(https:\/\/theprotocol\.it\/\)/);
    assert.match(res[2].reason, /an error \/ not-found page/);
    assert.ok(res[3].warnings.some((w) => /check it is the same posting/.test(w)), 'an aggregator / short link: kept with a warning');
    assert.deepEqual(pipe.updates.map(([id]) => id), [80, 83], 'nothing written for the redirected rows');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('capture --tabs: a tab that ended on a list (N=id: against the row) or on a home page (no row) is refused; a home page text is refused by its phrases', async () => {
  const dir = tmp();
  try {
    const d = fakeBrowser([
      { n: 1, url: 'https://himalayas.app/jobs', html: page('Senior Go Engineer') },
      { n: 2, url: 'https://weworkremotely.com/', html: page('Senior Go Engineer') },
      { n: 3, url: 'https://example-board.test/offer/991234-senior-go-engineer', html: HOME },
    ]);
    const pipe = fakePipe([{ id: 90, title: 'Senior Go Engineer', source_url: 'https://himalayas.app/companies/northwind/jobs/senior-go-engineer', posting_text: null }]);
    const res = await captureTabs(d, parseTabs('1=90,2,3'), ctxFor(dir, pipe));
    assert.deepEqual(res.map((r) => [r.status, r.code]), [['refused', 'redirected'], ['refused', 'redirected'], ['refused', 'landing']]);
    assert.match(res[0].reason, /a list of offers \(https:\/\/himalayas\.app\/jobs\)/);
    assert.match(res[1].reason, /not one posting/);
    assert.match(res[2].reason, /Dodaj ogłoszenie/);
    assert.deepEqual(pipe.updates, []);
    assert.deepEqual(readRecords(dir), [], 'no file either');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- audit / clear

const HOME_TEXT = '**Dodaj ogłoszenie**\n\n## Znajdź pracę w branży IT\n\n**Najpopularniejsze specjalizacje:**\n\nbackend\nfrontend\ndevOps\n\n'
  + 'Senior Go Engineer — Warszawa\nPlatform Engineer — Kraków\nData Engineer — Gdańsk\nCloud Engineer — Wrocław\n\nTysiące ofert pracy w IT w jednym miejscu.';
const LIST_TEXT = '## Remote jobs\n\nDiscover remote and work from home roles at companies that hire across Europe; filter by skill, seniority and time zone, and save a search for later. '
  + 'Platform Engineer at Northwind, Data Engineer at Tailspin Toys, Go Engineer at Adventure Works, SRE at Contoso — new roles every hour, updated all day.';

test('audit: a home page text, and one text under 3+ URLs of a site; never the texts themselves', () => {
  const rows = [
    { id: 1, source_url: 'https://theprotocol.it/praca/a,oferta,01000000-aaaa-bbbb-cccc-08df00000011', posting_text: HOME_TEXT },
    { id: 2, source_url: 'https://himalayas.app/companies/a/jobs/one-two-three', posting_text: LIST_TEXT },
    { id: 3, source_url: 'https://himalayas.app/companies/b/jobs/four-five-six', posting_text: `${LIST_TEXT} ` },
    { id: 4, source_url: 'https://himalayas.app/companies/c/jobs/seven-eight-nine', posting_text: LIST_TEXT },
    { id: 5, source_url: 'https://nofluffjobs.com/pl/job/go-engineer-northwind-remote', posting_text: LONG_BODY },
    { id: 6, source_url: 'https://nofluffjobs.com/pl/job/go-engineer-northwind-gdansk', posting_text: LONG_BODY },
    { id: 7, source_url: 'https://himalayas.app/companies/c/jobs/seven-eight-nine', posting_text: null },
  ];
  const found = auditCopies(rows);
  assert.deepEqual(found.map((r) => [r.id, r.kinds]), [[1, ['landing']], [2, ['shared']], [3, ['shared']], [4, ['shared']]], 'a pair of the same posting in two cities is not listed');
  assert.deepEqual(found[1].group, [2, 3, 4]);
  assert.ok(found[0].phrases.includes('Dodaj ogłoszenie'));
  assert.ok(!JSON.stringify(found).includes('Tysiące'), 'no text in the output');
});

test('CLI clear: --confirmed needed; a backup of the copies (0600) first, then posting_text is NULL; rows without a copy untouched', { skip: !hasSqlite }, async () => {
  const { openDb } = await import('../assets/crek-db.mjs');
  const d2 = tmp();
  try {
    const cfgPath = join(d2, 'crek.config.json');
    writeFileSync(cfgPath, JSON.stringify({ version: 2, db: { backend: 'sqlite', path_or_url: 'crek.db' } }));
    const db = await openDb({ backend: 'sqlite', path_or_url: 'crek.db' }, { baseDir: d2, create: true });
    await db.init();
    const a = await db.insertJob({ title: 'A', status: 'new', source_url: 'https://theprotocol.it/praca/a,oferta,01000000-aaaa-bbbb-cccc-08df00000011', posting_text: HOME_TEXT });
    const b = await db.insertJob({ title: 'B', status: 'new', source_url: 'https://example-board.test/offer/991234', posting_text: LIST_TEXT });
    const c = await db.insertJob({ title: 'C', status: 'new' });
    await db.close();
    const out = [];
    const err = [];
    const run = (...x) => main(x, { stdout: (s) => out.push(s), stderr: (s) => err.push(s) });
    assert.equal(await run('clear', '--ids', String(a), '--config', cfgPath), 2, 'no --confirmed');
    assert.equal(await run('audit', '--config', cfgPath, '--json'), 0);
    assert.deepEqual(JSON.parse(out.pop()).map((r) => r.id), [a]);
    assert.equal(await run('clear', '--ids', `${a},${c}`, '--confirmed', '--config', cfgPath, '--json'), 0);
    const res = JSON.parse(out.pop());
    assert.deepEqual(res.results.map((r) => [r.id, r.status]), [[a, 'cleared'], [c, 'nothing']]);
    assert.equal(statSync(res.backup).mode & 0o777, 0o600);
    assert.ok(res.backup.startsWith(join(d2, 'tmp', 'crek-backups', 'posting-text.')));
    assert.deepEqual(JSON.parse(readFileSync(res.backup, 'utf8')), [{ id: a, source_url: 'https://theprotocol.it/praca/a,oferta,01000000-aaaa-bbbb-cccc-08df00000011', posting_text: HOME_TEXT }]);
    const db2 = await openDb({ backend: 'sqlite', path_or_url: 'crek.db' }, { baseDir: d2 });
    assert.equal((await db2.getJob(a, { postingText: true })).posting_text, null);
    assert.ok((await db2.getJob(b, { postingText: true })).posting_text, 'the other row keeps its copy');
    await db2.close();
  } finally { rmSync(d2, { recursive: true, force: true }); }
});
