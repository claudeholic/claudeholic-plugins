// SPDX-License-Identifier: GPL-3.0-only
// crek-dedupe-check --ids on a SQLite pipeline: verdicts from stored data, and the note it
// suggests (date DD.MM.YYYY, match reasons always in English, the rest in the user's language).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDb } from '../assets/crek-db.mjs';

const [maj, min] = process.versions.node.split('.').map(Number);
const skip = !(maj > 22 || (maj === 22 && min >= 13)) && 'needs node:sqlite';
const SCRIPT = fileURLToPath(new URL('../assets/crek-dedupe-check.mjs', import.meta.url));
let dir;
const ids = {};

function run(lang, ...args) {
  const cfg = join(dir, `crek.${lang}.json`);
  writeFileSync(cfg, JSON.stringify({ version: 2, db: { backend: 'sqlite', path_or_url: 'crek.db' }, presentation: { language: lang } }));
  return spawnSync(process.execPath, [SCRIPT, '--config', cfg, ...args], { encoding: 'utf8' });
}

before(async () => {
  if (skip) return;
  dir = mkdtempSync(join(tmpdir(), 'crek-test-dedupe-'));
  const db = await openDb({ backend: 'sqlite', path_or_url: 'crek.db' }, { baseDir: dir, create: true });
  await db.init();
  ids.applied = await db.insertJob({ title: 'Platform Engineer', agency: 'Contoso', status: 'applied', applied_date: '2026-10-20',
    source_url: 'https://jobs.example.com/offer/1001', salary_min_hour: 150, salary_max_hour: 180 });
  ids.sameUrl = await db.insertJob({ title: 'Platform Engineer', agency: 'Contoso', status: 'new',
    source_url: 'https://jobs.example.com/offer/1001?utm_source=newsletter' });
  ids.likely = await db.insertJob({ title: 'Platform Engineer (m/f/d)', agency: 'Contoso', status: 'new',
    source_url: 'https://other-board.example.org/p/77', salary_min_hour: 160, salary_max_hour: 190 });
  ids.other = await db.insertJob({ title: 'Accountant', agency: 'Woodgrove Bank', status: 'new',
    source_url: 'https://bank.example.net/careers/9' });
  await db.close();
});
after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

test('dedupe --ids: duplicate, in_pipeline and keep from stored data', { skip }, () => {
  const r = run('pl', '--ids', [ids.sameUrl, ids.likely, ids.other, 99999].join(','), '--json');
  assert.equal(r.status, 0, r.stderr);
  const out = Object.fromEntries(JSON.parse(r.stdout).map((x) => [x.id, x]));
  assert.equal(out[ids.sameUrl].verdict, 'duplicate');
  assert.equal(out[ids.sameUrl].earlier_id, ids.applied);
  assert.equal(out[ids.likely].verdict, 'in_pipeline');
  assert.equal(out[ids.likely].earlier_id, ids.applied);
  assert.equal(out[ids.other].verdict, 'keep');
  assert.equal(out[99999].verdict, 'unknown');
  // A failure is a warning, never a note: the note is what gets appended to the row.
  assert.equal(out[99999].note, '');
  assert.equal(out[99999].warning, 'no such pipeline row');
});

test('dedupe text output: a failure goes to the warning column, not into a dated note', { skip }, () => {
  const r = run('pl', '--ids', '99999');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /#99999 \| nie wiadomo \| numery: - \| ! no such pipeline row/);
  assert.doesNotMatch(r.stdout, /\d\d\.\d\d\.\d{4}: no such pipeline row/);
});

test('dedupe language: --lang, then env CREK_LANG, then the config', { skip }, () => {
  const env = { ...process.env, CREK_LANG: 'en' };
  const cfg = join(dir, 'crek.pl.json');
  const viaEnv = spawnSync(process.execPath, [SCRIPT, '--config', cfg, '--ids', String(ids.other)], { encoding: 'utf8', env });
  assert.match(viaEnv.stdout, /\| keep/);
  const viaFlag = spawnSync(process.execPath, [SCRIPT, '--config', cfg, '--ids', String(ids.other), '--lang', 'pl'], { encoding: 'utf8', env });
  assert.match(viaFlag.stdout, /\| zostaje/);
});

test('dedupe notes: DD.MM.YYYY date, English match reasons, template in the user language', { skip }, () => {
  const pl = JSON.parse(run('pl', '--ids', String(ids.sameUrl), '--json').stdout)[0];
  assert.match(pl.note, /^\d\d\.\d\d\.\d{4}: twardy duplikat #\d+ Contoso \(applied 20\.10\) — wspólne: same URL \(sprawdzone /);
  assert.doesNotMatch(pl.note, /ten sam URL/);
  assert.equal(pl.evidence, 'same URL');
  const en = JSON.parse(run('en', '--ids', String(ids.sameUrl), '--json').stdout)[0];
  assert.match(en.note, /^\d\d\.\d\d\.\d{4}: hard duplicate of #\d+ Contoso \(applied 20\.10\) — shared: same URL \(checked /);
});

test('dedupe text output: verdicts and the summary follow the user language', { skip }, () => {
  const r = run('pl', '--ids', `${ids.sameUrl},${ids.other}`);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /#\d+ \| duplikat → #\d+ Contoso \(applied\)/);
  assert.match(r.stdout, /# crek-dedupe-check .*duplikaty: 1, .*do pokazania: 1, nieustalone: 0 \(z 2\)/);
});

// ---------------------------------------------------------------- posting_text (1.13)
// A second pipeline whose rows carry jobs.posting_text. The column is added here when crek-db's
// init does not create it yet, and filled with plain SQL, so the test does not depend on how
// crek-db writes it. Texts, numbers and companies are invented. Messages added in 1.13 are
// asserted by key OR text (the translator prints the key until i18n.json has it).

const VOCAB = ('cluster deploy pipeline service network storage observability gateway release incident '
  + 'terraform kubernetes helm ansible python golang linux kafka postgres redis grafana prometheus '
  + 'migration audit compliance latency throughput capacity rollout canary backup restore failover '
  + 'retail bank insurer logistics telecom energy media health travel airline factory warehouse').split(' ');
function prose(seed, n = 150) {
  let x = seed * 2654435761 >>> 0;
  const out = [];
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
    out.push(VOCAB[x % VOCAB.length]);
  }
  return out.join(' ');
}
const tx = {};
let dir2;

function run2(...args) {
  const cfg = join(dir2, 'crek.json');
  writeFileSync(cfg, JSON.stringify({ version: 2, db: { backend: 'sqlite', path_or_url: 'crek.db' }, presentation: { language: 'en' } }));
  return spawnSync(process.execPath, [SCRIPT, '--config', cfg, ...args], { encoding: 'utf8' });
}

before(async () => {
  if (skip) return;
  dir2 = mkdtempSync(join(tmpdir(), 'crek-test-dedupe-text-'));
  const db = await openDb({ backend: 'sqlite', path_or_url: 'crek.db' }, { baseDir: dir2, create: true });
  await db.init();
  const add = (row) => db.insertJob(row);
  // (a) a reference number only in the earlier entry's posting_text
  tx.refEarlier = await add({ title: 'Integration Engineer', agency: 'Litware', status: 'applied', applied_date: '2026-10-02',
    source_url: 'https://jobs.example.com/litware/integration' });
  tx.refCand = await add({ title: 'Middleware Engineer', agency: 'Tailspin Talent', status: 'new',
    source_url: 'https://careers.example.org/tailspin/88' });
  // (b) likely the same posting; the earlier entry has a copy (no refs in it) / has none
  tx.copyEarlier = await add({ title: 'Platform Engineer', agency: 'Fabrikam', status: 'applied', applied_date: '2026-10-05',
    source_url: 'https://jobs.example.com/fabrikam/platform' });
  tx.copyCand = await add({ title: 'Platform Engineer (m/f)', agency: 'Fabrikam', status: 'new',
    source_url: 'https://other.example.net/fabrikam/p1', description: 'REF: FAB-30117' });
  tx.bareEarlier = await add({ title: 'Data Engineer', agency: 'Adatum', status: 'applied', applied_date: '2026-10-06',
    source_url: 'https://jobs.example.com/adatum/data' });
  tx.bareCand = await add({ title: 'Data Engineer', agency: 'Adatum', status: 'new',
    source_url: 'https://other.example.net/adatum/d1', description: 'REF: ADT-77310' });
  // (c) the same client text through two agencies, different titles
  tx.bodyEarlier = await add({ title: 'Site Reliability Engineer', agency: 'Northwind Consulting', status: 'applied',
    applied_date: '2026-10-08', source_url: 'https://jobs.example.com/northwind/sre' });
  tx.bodyCand = await add({ title: 'Kubernetes Platform Specialist', agency: 'Contoso Staffing', status: 'new',
    source_url: 'https://other.example.net/contoso/k8s' });
  for (let i = 0; i < 4; i++) {
    tx[`filler${i}`] = await add({ title: `Unrelated role ${i}`, agency: 'Initech', status: 'new',
      source_url: `https://jobs.example.com/initech/${i}` });
  }
  await db.close();

  const { DatabaseSync } = await import('node:sqlite');
  const raw = new DatabaseSync(join(dir2, 'crek.db'));
  if (!raw.prepare('PRAGMA table_info(jobs)').all().some((c) => c.name === 'posting_text')) {
    raw.exec('ALTER TABLE jobs ADD COLUMN posting_text TEXT');
  }
  const set = raw.prepare('UPDATE jobs SET posting_text = ? WHERE id = ?');
  const client = prose(700, 260);
  set.run(`## Integration Engineer\n${prose(701)}\n\n**Job no.:** JOB-4QZ7M\n`, tx.refEarlier);
  set.run(`## Middleware Engineer\n${prose(702)}\nJob no.: JOB-4QZ7M`, tx.refCand);
  set.run(`## Platform Engineer\n${prose(703)}`, tx.copyEarlier);
  set.run(`Northwind Consulting is hiring for a client. ${prose(704, 20)}\n\n${client}\n\nNorthwind: ${prose(705, 20)}`, tx.bodyEarlier);
  set.run(`## Contoso Staffing\nFor our client: ${prose(706, 20)}\n\n${client}\n\n*Contoso* ${prose(707, 20)}`, tx.bodyCand);
  for (let i = 0; i < 4; i++) set.run(prose(710 + i, 200), tx[`filler${i}`]);
  raw.close();
});
after(() => { if (dir2) rmSync(dir2, { recursive: true, force: true }); });

const byIdOf = (r) => Object.fromEntries(JSON.parse(r.stdout).map((x) => [x.id, x]));

test('dedupe --ids: a number only in posting_text of the earlier entry is a duplicate, no browser', { skip }, () => {
  const r = run2('--ids', String(tx.refCand), '--json');
  assert.equal(r.status, 0, r.stderr);
  const out = byIdOf(r)[tx.refCand];
  assert.equal(out.verdict, 'duplicate');
  assert.equal(out.earlier_id, tx.refEarlier);
  assert.match(out.evidence, /JOB-4QZ7M/);
  assert.ok(out.refs.includes('JOB-4QZ7M'));
});

test('dedupe: a stored copy of the earlier entry means nothing to open (needs_earlier false)', { skip }, () => {
  const out = byIdOf(run2('--ids', `${tx.copyCand},${tx.bareCand}`, '--json'));
  const withCopy = out[tx.copyCand];
  assert.equal(withCopy.verdict, 'in_pipeline');
  assert.equal(withCopy.earlier_id, tx.copyEarlier);
  assert.equal(withCopy.earlier_has_posting_text, true);
  assert.equal(withCopy.needs_earlier, false);
  assert.equal(withCopy.warning, null);
  // without a copy (and without refs) the earlier page would have to be opened, and a warning says so
  const bare = out[tx.bareCand];
  assert.equal(bare.verdict, 'in_pipeline');
  assert.equal(bare.earlier_has_posting_text, false);
  assert.equal(bare.needs_earlier, true);
  assert.match(bare.warning, /dedupe\.warn\.no_posting_text|has no posting_text/);
});

test('dedupe: a text similar to an applied entry\'s (an agency\'s intro and footer around it) stays in the batch with the note, never duplicate', { skip }, () => {
  const out = byIdOf(run2('--ids', String(tx.bodyCand), '--json'))[tx.bodyCand];
  assert.equal(out.verdict, 'keep', 'decision: only similar — the user decides on the row, it does not go under the table');
  assert.equal(out.earlier_id, tx.bodyEarlier);
  assert.equal(out.same_body, true);
  assert.ok(out.body_similarity >= 0.8, String(out.body_similarity));
  assert.match(out.note, /dedupe\.note\.same_body|same posting text \d+%/);
});

test('dedupe text output: the missing-copy warning is in the warning column', { skip }, () => {
  const r = run2('--ids', String(tx.bareCand));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\| ! (dedupe\.warn\.no_posting_text|#\d+ has no posting_text — compared by refs\/title only)/);
});
