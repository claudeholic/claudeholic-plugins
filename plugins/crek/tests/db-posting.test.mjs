// SPDX-License-Identifier: GPL-3.0-only
// jobs.posting_text (crek 1.13): the posting's own text. Never in jobs:list / jobs:get unless asked
// for, normalised and limited on write, HTML refused, added to an older database by `init`,
// searched only with --in-posting; an http-api server is asked what it supports (GET stats).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { openDb, DbError } from '../assets/crek-db.mjs';
import { POSTING_TEXT_LIMIT, TRUNCATION_MARK, toPlain } from '../assets/crek-posting-format.mjs';

const [maj, min] = process.versions.node.split('.').map(Number);
const hasSqlite = maj > 22 || (maj === 22 && min >= 13);
const ASSETS = fileURLToPath(new URL('../assets/', import.meta.url));
const TEXT = '## Requirements\n- **Kubernetes** in production\n- *Terraform*\n\nJob no. JOB-7K2QX';
let dir;

before(() => { dir = mkdtempSync(join(tmpdir(), 'crek-test-posting-')); });
after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

/** A database the way crek 1.12 created it: no posting_text column. */
async function oldDatabase(name) {
  const { DatabaseSync } = await import('node:sqlite');
  const file = join(dir, name);
  const d = new DatabaseSync(file);
  d.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, agency TEXT, hiring_company TEXT,
    source TEXT, source_url TEXT, apply_url TEXT, location TEXT, work_mode TEXT, salary_min_hour INTEGER,
    salary_max_hour INTEGER, salary_min_month INTEGER, salary_max_month INTEGER, salary_currency TEXT DEFAULT 'PLN',
    seniority TEXT, technologies TEXT, description TEXT, match_score INTEGER, cv_dir TEXT, status TEXT DEFAULT 'new',
    applied_date TEXT, response_date TEXT, my_rate_min INTEGER, my_rate_max INTEGER, my_rate_unit TEXT,
    my_rate_currency TEXT, duplicate_of_id INTEGER, notes TEXT, communication TEXT, meetings TEXT,
    found_at TEXT DEFAULT (datetime('now', 'localtime')), updated_at TEXT DEFAULT (datetime('now', 'localtime')));
    CREATE TABLE contacts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, company_name TEXT NOT NULL,
    role TEXT, phone TEXT, email TEXT, linkedin_url TEXT, notes TEXT, UNIQUE (name, company_name));
    CREATE TABLE job_contacts (job_id INTEGER NOT NULL, contact_id INTEGER NOT NULL, PRIMARY KEY (job_id, contact_id));
    INSERT INTO jobs (title, status) VALUES ('Old row', 'new');`);
  d.close();
  return file;
}

test('sqlite: an old database reads fine, refuses a posting_text write with the init hint; init adds the column once', { skip: !hasSqlite }, async () => {
  await oldDatabase('old.db');
  const db = await openDb({ backend: 'sqlite', path_or_url: 'old.db' }, { baseDir: dir });
  assert.equal((await db.listJobs()).length, 1);
  await assert.rejects(db.updateJob(1, { posting_text: TEXT }), /no posting_text column.*init/);
  assert.deepEqual(await db.postingInfo(), { column: false, rows_with_text: 0 });
  assert.deepEqual((await db.init()).migrated, ['posting_text']);
  assert.deepEqual((await db.init()).migrated, []);
  assert.equal(await db.updateJob(1, { posting_text: TEXT }), true);
  assert.deepEqual(await db.postingInfo(), { column: true, rows_with_text: 1 });
  await db.close();
});

test('sqlite: posting_text only when asked for; normalised; HTML refused; cut at the limit with the mark', { skip: !hasSqlite }, async () => {
  const db = await openDb({ backend: 'sqlite', path_or_url: 'new.db' }, { baseDir: dir, create: true });
  await db.init();
  const id = await db.insertJob({ title: 'Platform Engineer', status: 'new', posting_text: `${TEXT}  \r\n\r\n\r\n\tend\u0007` });
  assert.equal('posting_text' in (await db.listJobs())[0], false);
  assert.equal('posting_text' in (await db.getJob(id)), false);
  const full = await db.getJob(id, { postingText: true });
  assert.equal(full.posting_text, `${TEXT}\n\n  end`);
  assert.equal((await db.listJobs({ postingText: true }))[0].posting_text, full.posting_text);
  await assert.rejects(db.updateJob(id, { posting_text: '<div><p>Hello</p><br></div>' }), (e) => e instanceof DbError && /not HTML/.test(e.message));
  assert.equal(await db.updateJob(id, { posting_text: 'Less than <3 years is fine' }), true);
  const long = await db.insertJob({ title: 'Long', status: 'new', posting_text: 'word '.repeat(30000) });
  const stored = (await db.getJob(long, { postingText: true })).posting_text;
  assert.ok(stored.length <= POSTING_TEXT_LIMIT);
  assert.ok(stored.endsWith(TRUNCATION_MARK));
  await assert.rejects(db.appendJob(id, 'posting_text', 'x'), /jobs:append works on/);
  await db.close();
});

test('sqlite: --search finds by source_url; posting_text is searched only with inPosting (plain form too)', { skip: !hasSqlite }, async () => {
  const db = await openDb({ backend: 'sqlite', path_or_url: 'search.db' }, { baseDir: dir, create: true });
  await db.init();
  const a = await db.insertJob({ title: 'Cloud Developer', status: 'new', source_url: 'https://www.linkedin.com/jobs/view/4400000999/' });
  const b = await db.insertJob({ title: 'SRE', status: 'new', posting_text: 'We run **Kafka** on **bare** metal' });
  assert.deepEqual((await db.listJobs({ search: '4400000999' })).map((j) => j.id), [a]);
  assert.deepEqual(await db.listJobs({ search: 'Kafka' }), []);
  const hit = await db.listJobs({ search: 'Kafka', inPosting: true });
  assert.deepEqual(hit.map((j) => j.id), [b]);
  assert.equal('posting_text' in hit[0], false);
  // "Kafka on bare" crosses the ** marks: found in the plain form.
  assert.deepEqual((await db.listJobs({ search: 'kafka on bare', inPosting: true })).map((j) => j.id), [b]);
  await db.close();
});

test('sqlite CLI: jobs:list / jobs:get never print posting_text by default; --fields and jobs:posting do; raw text round-trips', { skip: !hasSqlite }, () => {
  const cfg = join(dir, 'crek.config.json');
  writeFileSync(cfg, JSON.stringify({ version: 2, db: { backend: 'sqlite', path_or_url: 'cli.db' } }));
  const run = (args, input) => spawnSync(process.execPath, [join(ASSETS, 'crek-db.mjs'), '--config', cfg, ...args], { encoding: 'utf8', input });
  assert.equal(run(['init']).status, 0);
  const { id } = JSON.parse(run(['jobs:add', '-'], JSON.stringify({ title: 'Data Engineer', status: 'new' })).stdout);
  const raw = 'Zażółć gęślą jaźń 🚀\n- **Python**\n  - *Airflow*\n\nKoniec';
  const set = run(['jobs:posting', String(id), '--set', '-'], raw);
  assert.equal(set.status, 0, set.stderr);
  assert.equal(run(['jobs:posting', String(id)]).stdout, `${raw}\n`);
  const list = run(['jobs:list']);
  assert.equal(list.status, 0);
  assert.doesNotMatch(list.stdout, /posting_text|Zażółć/);
  assert.doesNotMatch(run(['jobs:get', String(id)]).stdout, /posting_text|Zażółć/);
  assert.equal(JSON.parse(run(['jobs:list', '--fields', 'id,posting_text']).stdout)[0].posting_text, raw);
  assert.equal(JSON.parse(run(['jobs:get', String(id), '--fields', 'title,posting_text']).stdout).posting_text, raw);
  assert.equal(JSON.parse(run(['jobs:list', '--search', 'Airflow', '--in-posting']).stdout).length, 1);
  assert.equal(run(['jobs:list', '--in-posting']).status, 2);
  const info = JSON.parse(run(['info']).stdout);
  assert.deepEqual(info.posting_text, { column: true, rows_with_text: 1 });
  const html = run(['jobs:update', String(id), JSON.stringify({ posting_text: '<ul><li>a</li></ul>' }), '--force']);
  assert.equal(html.status, 1);
  assert.match(html.stderr, /^error: posting_text must be CREK posting text, not HTML/);
});

test('http: a current server (features) — search and posting_text go to the server, with=posting_text only on request', async () => {
  const seen = [];
  const rows = [{ id: 1, title: 'SRE', status: 'new', posting_text: 'Kafka' }];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      seen.push({ method: req.method, route: u.searchParams.get('route'), params: Object.fromEntries(u.searchParams), body });
      const send = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      const route = u.searchParams.get('route');
      if (route === 'stats') return send({ total: 1, contacts_count: 0, features: ['append', 'search_urls', 'search_posting', 'posting_text'], posting_text: { column: true, rows_with_text: 1 } });
      if (route === 'jobs') return send(rows.map((r) => (u.searchParams.get('with') === 'posting_text' ? r : { ...r, posting_text: undefined })));
      if (route === 'jobs/1' && req.method === 'PUT') return send({ ok: true });
      if (route === 'jobs/1') return send(rows[0]);
      return send({});
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const db = await openDb({ backend: 'http-api', path_or_url: `http://127.0.0.1:${server.address().port}/api.php`, token: 'x'.repeat(64) });
    assert.equal('posting_text' in (await db.listJobs())[0], false);
    assert.equal(seen.at(-1).params.with, undefined);
    assert.equal((await db.listJobs({ postingText: true }))[0].posting_text, 'Kafka');
    assert.equal(seen.at(-1).params.with, 'posting_text');
    await db.listJobs({ search: '4400000123' });
    assert.equal(seen.at(-1).params.search, '4400000123');
    const found = await db.listJobs({ search: 'Kafka', inPosting: true });
    // the plain form is searched on this side: the copies come with=posting_text, never shown
    assert.equal(seen.at(-1).params.with, 'posting_text');
    assert.deepEqual(found.map((r) => r.id), [1]);
    assert.equal('posting_text' in found[0], false);
    assert.equal('posting_text' in (await db.getJob(1)), false);
    assert.equal((await db.getJob(1, { postingText: true })).posting_text, 'Kafka');
    assert.equal(await db.updateJob(1, { posting_text: '**A** line  \r\n' }), true);
    assert.equal(JSON.parse(seen.at(-1).body).posting_text, '**A** line');
    assert.deepEqual(await db.postingInfo(), { column: true, rows_with_text: 1 });
  } finally { server.close(); }
});

test('plain form used by --in-posting matches what crek-match compares', () => {
  assert.equal(toPlain('We run **Kafka** on **bare** metal'), 'We run Kafka on bare metal');
});

test('sqlite CLI: --ids and has_posting_text tell which rows have a copy without reading any; a copy is never overwritten or emptied by accident', { skip: !hasSqlite }, () => {
  const cfg = join(dir, 'guard.config.json');
  writeFileSync(cfg, JSON.stringify({ version: 2, db: { backend: 'sqlite', path_or_url: 'guard.db' } }));
  const run = (args, input) => spawnSync(process.execPath, [join(ASSETS, 'crek-db.mjs'), '--config', cfg, ...args], { encoding: 'utf8', input });
  assert.equal(run(['init']).status, 0);
  const a = JSON.parse(run(['jobs:add', '-'], JSON.stringify({ title: 'A', status: 'new', posting_text: TEXT })).stdout).id;
  const b = JSON.parse(run(['jobs:add', '-'], JSON.stringify({ title: 'B', status: 'new' })).stdout).id;
  JSON.parse(run(['jobs:add', '-'], JSON.stringify({ title: 'C', status: 'new' })).stdout);
  const flags = JSON.parse(run(['jobs:list', '--ids', `${a},${b}`, '--fields', 'id,has_posting_text']).stdout);
  assert.deepEqual(flags.sort((x, y) => x.id - y.id), [{ id: a, has_posting_text: true }, { id: b, has_posting_text: false }]);
  assert.doesNotMatch(run(['jobs:list', '--ids', `${a}`, '--fields', 'id,has_posting_text']).stdout, /Kubernetes/);
  // an empty input stores nothing (and never clears)
  const empty = run(['jobs:posting', String(a), '--set', '-'], '');
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /got no text/);
  assert.equal(run(['jobs:posting', String(a)]).stdout, `${TEXT}\n`);
  // a row with a copy: --set and jobs:update need --force
  assert.match(run(['jobs:posting', String(a), '--set', '-'], 'another text').stderr, /already has posting_text/);
  assert.match(run(['jobs:update', String(a), JSON.stringify({ posting_text: '' })]).stderr, /already has posting_text/);
  assert.equal(run(['jobs:posting', String(b), '--set', '-'], 'a first copy').status, 0);
  assert.equal(run(['jobs:posting', String(a), '--set', '-', '--force'], 'replaced').status, 0);
  assert.equal(run(['jobs:posting', String(a)]).stdout, 'replaced\n');
});

test('http: copies travel in pages of 200 when the server can page; flags=1 asks for has_posting_text', async () => {
  const seen = [];
  const all = Array.from({ length: 450 }, (_, i) => ({ id: i + 1, title: `T${i}`, status: 'new', posting_text: `copy ${i}` }));
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    seen.push(Object.fromEntries(u.searchParams));
    const send = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.searchParams.get('route') === 'stats') return send({ total: 450, features: ['append', 'search_urls', 'paging', 'flags', 'search_posting', 'posting_text'] });
    const limit = Number(u.searchParams.get('limit') || all.length);
    const offset = Number(u.searchParams.get('offset') || 0);
    const withText = u.searchParams.get('with') === 'posting_text';
    const flags = u.searchParams.get('flags') === '1';
    send(all.slice(offset, offset + limit).map(({ posting_text: p, ...r }) => ({ ...r, ...(withText ? { posting_text: p } : {}), ...(flags ? { has_posting_text: 1 } : {}) })));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const db = await openDb({ backend: 'http-api', path_or_url: `http://127.0.0.1:${server.address().port}/api.php`, token: 'x'.repeat(64) });
    const rows = await db.listJobs({ postingText: true });
    assert.equal(rows.length, 450);
    assert.deepEqual(seen.filter((p) => p.route === 'jobs').map((p) => p.offset), ['0', '200', '400']);
    assert.ok(seen.filter((p) => p.route === 'jobs').every((p) => p.limit === '200'));
    seen.length = 0;
    const plain = await db.listJobs({ flag: true });
    assert.equal(plain.length, 450);
    assert.equal(seen.filter((p) => p.route === 'jobs').length, 1, 'no paging without the copies');
    assert.equal(plain[0].has_posting_text, true);
    assert.equal('posting_text' in plain[0], false);
  } finally { server.close(); }
});
