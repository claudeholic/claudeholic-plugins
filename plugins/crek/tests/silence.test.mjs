// SPDX-License-Identifier: GPL-3.0-only
// crek-silence: applied / interview rows quiet for pipeline.silence_after_days become
// pipeline.silence_status (rejected / closed) with a dated note; keep only lists them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { silencePolicy, silenceOf, logDates, silenceNote, proposeYears, applyYears } from '../assets/crek-silence.mjs';
import { translator } from '../assets/crek-i18n.mjs';
import { openDb } from '../assets/crek-db.mjs';

const [maj, min] = process.versions.node.split('.').map(Number);
const hasSqlite = maj > 22 || (maj === 22 && min >= 13);
const SCRIPT = fileURLToPath(new URL('../assets/crek-silence.mjs', import.meta.url));
const TODAY = '2026-11-21';
let dir;
before(() => { dir = mkdtempSync(join(tmpdir(), 'crek-test-silence-')); });
after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

test('policy: 21 days and keep unless the config says otherwise', () => {
  assert.deepEqual(silencePolicy({}), { days: 21, status: 'keep' });
  assert.deepEqual(silencePolicy({ pipeline: { silence_after_days: 14, silence_status: 'rejected' } }), { days: 14, status: 'rejected' });
});

test('silence: counted from the later of their last word, our application and a material we sent — never from a reminder', () => {
  assert.deepEqual(logDates('30.10.2026: sent\n- 2026-11-02 call\nno date here\n31.02.2026: bad'), ['2026-10-30', '2026-11-02']);
  assert.deepEqual(logDates('Python 3.11, rate 22.5 USD/h, k8s 1.11'), [], 'numbers are not dates');
  const job = { status: 'applied', applied_date: '2026-10-20', communication: '20.10.2026: → applied\n25.10.2026: ← recruiter wrote back' };
  assert.deepEqual(silenceOf(job, { days: 21, today: TODAY }), { silent: true, undated: 0, last: '2026-10-25', days: 27, reason: 'no word from the other side for 27 days (since 25.10.2026)' });
  // our reminder does not restart the count
  assert.equal(silenceOf({ ...job, communication: `${job.communication}\n15.11.2026: ↻ reminder sent` }, { days: 21, today: TODAY }).silent, true);
  // a material they asked for does
  assert.equal(silenceOf({ ...job, communication: `${job.communication}\n18.11.2026: → the task they asked for` }, { days: 21, today: TODAY }).silent, false);
  // review scenario: their invitation weeks ago, our application a week ago — not silent
  const early = { status: 'applied', applied_date: '2026-11-15', communication: '20.10.2026: ← the recruiter invites to apply\n15.11.2026: → CV sent' };
  assert.equal(silenceOf(early, { days: 21, today: TODAY }).silent, false);
  assert.equal(silenceOf({ ...early, communication: '01.10.2026: ← LinkedIn message' }, { days: 21, today: TODAY }).silent, false, 'applied_date alone counts too');
  assert.equal(silenceOf({ status: 'applied', applied_date: '2026-11-15', response_date: '2026-10-01' }, { days: 21, today: TODAY }).silent, false, 'an older response_date never shortens it');
  // an unmarked line of an older log counts as contact — on the side of waiting
  assert.equal(silenceOf({ ...job, communication: '15.11.2026: answer' }, { days: 21, today: TODAY }).silent, false);
  assert.equal(silenceOf({ ...job, status: 'new' }, { days: 21, today: TODAY }).silent, false);
  assert.equal(silenceOf({ status: 'interview', found_at: '2026-09-01 10:00:00' }, { days: 21, today: TODAY }).silent, true);
  assert.equal(silenceOf({ ...job, notes: '18.11.2026: ← phone call from the recruiter' }, { days: 21, today: TODAY }).silent, false);
  assert.equal(silenceOf({ ...job, notes: '18.11.2026: skipped the follow-up' }, { days: 21, today: TODAY }).silent, true);
});

test('a date ahead holds the silence until that day; then the count starts from it', () => {
  const base = { status: 'interview', applied_date: '2026-09-20', communication: '20.09.2026: → applied\n01.10.2026: ← we will come back to you after 01.12.2026' };
  const held = silenceOf(base, { days: 21, today: TODAY });
  assert.equal(held.silent, false);
  assert.match(held.reason, /a date ahead \(01\.12\.2026/);
  assert.equal(silenceOf(base, { days: 21, today: '2026-12-15' }).silent, false, '14 days after the date they gave');
  assert.equal(silenceOf(base, { days: 21, today: '2026-12-23' }).silent, true, '22 days after it');
  assert.equal(silenceOf({ ...base, meetings: '25.11.2026 14:00 CET — technical interview' }, { days: 21, today: TODAY }).silent, false);
});

test('a date without a year is never guessed: anywhere in meetings, at a line start in the other logs; "3.11 Python" is not a date', () => {
  const job = { status: 'interview', applied_date: '2026-10-20', communication: '28.10.2026: ← call', meetings: 'Technical interview on 25.11 at 14:00 (Teams)' };
  const s = silenceOf(job, { days: 21, today: TODAY });
  assert.equal(s.silent, false);
  assert.equal(s.undated, 1);
  assert.match(s.reason, /without a year/);
  assert.equal(silenceOf({ ...job, meetings: '', notes: '3.11 Python wymagany\n3.5 roku doświadczenia' }, { days: 21, today: TODAY }).undated, 0);
  const p = proposeYears(job);
  assert.equal(p.length, 1);
  assert.equal(p[0].certain, false, 'inside a line: always uncertain');
  assert.equal(applyYears(job, p, { year: 2026 }).meetings, 'Technical interview on 25.11.2026 at 14:00 (Teams)');
  const c = proposeYears({ found_at: '2026-10-01', communication: '20.10.2026: → applied\n18.11: ← call' });
  assert.deepEqual([c[0].year, c[0].certain, c[0].fixed], [2026, true, '18.11.2026: ← call']);
  // the turn of a year: --year sets the uncertain one only; a date with its year is never touched
  const turn = { communication: '10.12.2025: → sent\n20.12: ← invitation\n05.01: ← interview held\n20.12.2025: → thanks' };
  const pp = proposeYears(turn);
  // the year from the dated line before: 20.12 → 2025, 05.01 → 2026 (the log runs forward), both sure
  assert.deepEqual(pp.map((x) => [x.year, x.certain]), [[2025, true], [2026, true]]);
  const out = applyYears(turn, pp, { year: 2026 }).communication;
  assert.equal(out, '10.12.2025: → sent\n20.12.2025: ← invitation\n05.01.2026: ← interview held\n20.12.2025: → thanks');
  assert.equal(proposeYears({ communication: '3.5 roku doświadczenia w 22.5 USD' }).length, 0, 'quantities are not dates');
});

test('note: dated, in the presentation language, with the date of the last activity and the weeks', () => {
  assert.equal(silenceNote(translator('pl'), 'rejected', { last: '2026-10-25', days: 27, today: TODAY }),
    '21.11.2026: ciche odrzucenie — brak odpowiedzi od 25.10 (3 tyg.)');
  assert.equal(silenceNote(translator('en'), 'closed', { last: '2026-10-25', days: 27, today: TODAY }),
    '21.11.2026: closed after silence — no reply since 25.10 (3 weeks)');
});

test('CLI: list, then --apply sets rejected with the note; a row that is not silent is refused', { skip: !hasSqlite }, async () => {
  const cfgPath = join(dir, 'crek.config.json');
  const base = { version: 2, db: { backend: 'sqlite', path_or_url: 'crek.db' }, presentation: { language: 'pl' } };
  writeFileSync(cfgPath, JSON.stringify({ ...base, pipeline: { silence_after_days: 21, silence_status: 'rejected' } }));
  const db = await openDb({ backend: 'sqlite', path_or_url: 'crek.db' }, { baseDir: dir, create: true });
  await db.init();
  const quiet = await db.insertJob({ title: 'SRE', hiring_company: 'Contoso', status: 'applied', applied_date: '2026-10-20' });
  const fresh = await db.insertJob({ title: 'DevOps', hiring_company: 'Initech', status: 'applied', applied_date: '2026-11-18' });
  await db.close();
  const run = (...a) => spawnSync(process.execPath, [SCRIPT, '--config', cfgPath, '--today', TODAY, '--json', ...a], { encoding: 'utf8' });
  const list = JSON.parse(run().stdout);
  assert.deepEqual(list.rows.map((r) => r.id), [quiet]);
  assert.equal(run('--apply', `${quiet}`).status, 2, '--apply needs --confirmed');
  const applied = run('--apply', `${quiet},${fresh}`, '--confirmed');
  assert.equal(applied.status, 0, applied.stderr);
  const out = JSON.parse(applied.stdout).rows;
  assert.equal(out[0].status, 'rejected');
  assert.match(out[1].refused, /not silent/);
  const db2 = await openDb({ backend: 'sqlite', path_or_url: 'crek.db' }, { baseDir: dir });
  const row = await db2.getJob(quiet);
  assert.equal(row.status, 'rejected');
  assert.equal(row.notes, '21.11.2026: ciche odrzucenie — brak odpowiedzi od 20.10 (4 tyg.)');
  assert.equal((await db2.getJob(fresh)).status, 'applied');
  await db2.close();
  // keep: nothing written
  writeFileSync(cfgPath, JSON.stringify({ ...base, pipeline: { silence_status: 'keep' } }));
  const db3 = await openDb({ backend: 'sqlite', path_or_url: 'crek.db' }, { baseDir: dir });
  const other = await db3.insertJob({ title: 'Cloud', status: 'interview', applied_date: '2026-09-01' });
  await db3.close();
  const kept = JSON.parse(run('--apply', String(other), '--confirmed').stdout).rows[0];
  assert.equal(kept.kept, true);
});

test('CLI --fix-dates: proposals, then --apply after a backup (0600); uncertain rows need --year', { skip: !hasSqlite }, async () => {
  const { statSync, readdirSync } = await import('node:fs');
  const d2 = mkdtempSync(join(tmpdir(), 'crek-test-fixdates-'));
  try {
    const cfgPath = join(d2, 'crek.config.json');
    writeFileSync(cfgPath, JSON.stringify({ version: 2, db: { backend: 'sqlite', path_or_url: 'crek.db' } }));
    const db = await openDb({ backend: 'sqlite', path_or_url: 'crek.db' }, { baseDir: d2, create: true });
    await db.init();
    const a = await db.insertJob({ title: 'A', status: 'applied', communication: '20.10.2026: → applied\n18.11: ← call' });
    // a note opening with a date, no dated line before it, more than ten months before the row last
    // changed: no sure year
    const b = await db.insertJob({ title: 'B', status: 'interview', notes: '15.12: ← old call' });
    await db.close();
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(join(d2, 'crek.db'));
    raw.prepare('UPDATE jobs SET updated_at = ?, found_at = ? WHERE id = ?').run('2026-11-22 10:00:00', '2026-10-01 10:00:00', b);
    raw.prepare('UPDATE jobs SET updated_at = ?, found_at = ? WHERE id = ?').run('2026-11-22 10:00:00', '2026-10-01 10:00:00', a);
    raw.close();
    const run = (...x) => spawnSync(process.execPath, [SCRIPT, '--config', cfgPath, '--fix-dates', ...x], { encoding: 'utf8' });
    const list = JSON.parse(run('--json').stdout).rows;
    assert.deepEqual(list.map((r) => r.id).sort(), [a, b].sort());
    assert.equal(run('--apply', String(a)).status, 2, '--confirmed needed');
    const w = run('--apply', `${a},${b}`, '--confirmed');
    assert.equal(w.status, 0, w.stderr);
    assert.match(w.stdout, new RegExp(`#${b} \\| refused — uncertain years`));
    const bdir = join(d2, 'tmp', 'crek-backups');
    const f = readdirSync(bdir).find((x) => x.startsWith('dates.'));
    assert.equal(statSync(join(bdir, f)).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(join(bdir, f), 'utf8')).find((r) => r.id === a).communication, '20.10.2026: → applied\n18.11: ← call');
    assert.equal(run('--apply', String(b), '--year', `${b}=2025`, '--confirmed').status, 0);
    const db2 = await openDb({ backend: 'sqlite', path_or_url: 'crek.db' }, { baseDir: d2 });
    assert.equal((await db2.getJob(a)).communication, '20.10.2026: → applied\n18.11.2026: ← call');
    assert.equal((await db2.getJob(b)).notes, '15.12.2025: ← old call');
    await db2.close();
  } finally { rmSync(d2, { recursive: true, force: true }); }
});
