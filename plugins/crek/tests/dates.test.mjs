// SPDX-License-Identifier: GPL-3.0-only
// crek-dates: what is a date in a log, and the year of one written without it — from its context,
// never a guess that moves a past event into next year.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { yearlessDates, fullDates, yearFor, withYear, AHEAD_DAYS } from '../assets/crek-dates.mjs';
import { proposeYears, applyYears } from '../assets/crek-silence.mjs';

const dm = (line) => yearlessDates(line).map((d) => `${d.day}.${d.month}`);

test('a date without a year is a day and a two-digit month on its own — not a decimal, a version, an amount, an IP', () => {
  assert.deepEqual(dm('applied 08.09'), ['8.9']);
  assert.deepEqual(dm('opis rozmowy 11.11'), ['11.11']);
  assert.deepEqual(dm('(15.10)'), ['15.10']);
  assert.deepEqual(dm('zakres 27.08-26.09.'), ['27.8', '26.9'], 'a range: both ends');
  assert.deepEqual(dm('27.08–26.09'), ['27.8', '26.9']);
  for (const no of ['Fable 5.2', 'ok. 10.5-11.7k', 'ok. 10.5-11.07k', 'stawka 150.11 PLN', 'wersja 1.11.6', 'IP 10.10.1.1',
    'Python 3.11', 'k8s 1.11', 'v2.10', '3.5 roku', '22.5 USD/h', 'o 10.15 rozmowa', '26.08.2026 applied', 'Sonnet 4.5', 'kurs 4.25 zł']) {
    assert.deepEqual(dm(no), [], no);
  }
});

test('a date with its year is never touched', () => {
  assert.deepEqual(fullDates('26.08.2026 i 2026-10-16').map((d) => d.iso), ['2026-08-26', '2026-10-16']);
  const job = { found_at: '2026-09-01 10:00:00', updated_at: '2026-11-20 10:00:00',
    notes: '20.12.2025: → sent\n03.11.2026: skan 10 (junior/mid, 03.11)\n2026-10-16 decyzja (skan 15.10)' };
  const p = proposeYears(job);
  const out = applyYears(job, p).notes;
  assert.ok(out.startsWith('20.12.2025: → sent\n03.11.2026: skan 10 (junior/mid, 03.11.2026)\n2026-10-16 decyzja (skan 15.10.2026)'), out);
  assert.ok(p.every((x) => x.certain), 'the year of the line itself: sure');
});

test('the year from the context: the line, an earlier line, the row — a past event never lands in next year', () => {
  assert.deepEqual(yearFor({ day: 15, month: 10 }, { line: '2026-10-16 skan 15.10' }), { year: 2026, certain: true, from: 'line' });
  assert.deepEqual(yearFor({ day: 27, month: 10 }, { line: 'applied 27.10', earlier: ['30.10.2026: ← answer'] }), { year: 2026, certain: true, from: 'earlier line' });
  // from the row: updated_at bounds it, found_at confirms
  const row = { updatedAt: '2026-11-22 10:00:00', foundAt: '2026-09-01 10:00:00' };
  assert.deepEqual(yearFor({ day: 8, month: 9 }, { line: 'applied 08.09', ...row }), { year: 2026, certain: true, from: 'row' });
  assert.deepEqual(yearFor({ day: 11, month: 11 }, { line: 'opis rozmowy 11.11', ...row }), { year: 2026, certain: true, from: 'row' });
  assert.equal(yearFor({ day: 15, month: 10 }, { line: '(15.10)', ...row }).year, 2026);
  // a date a few weeks ahead of the line (a meeting) is next year only when it is ahead of it
  // a line opening with a date without a year is the next entry of the log: on or after the one before
  assert.deepEqual(yearFor({ day: 5, month: 1, at: 0, start: true }, { line: '05.01: ← interview', earlier: ['20.12.2026: → sent'] }), { year: 2027, certain: true, from: 'earlier line' });
  // inside a line: in the past of its entry date — "pierwotnie 21.01" written on 15.11.2026 is January 2026
  assert.equal(yearFor({ day: 21, month: 1, at: 22 }, { line: '15.11.2026: pierwotnie 21.01' }).year, 2026);
  // announced ahead ("rozmowa", "do", meetings): up to AHEAD_DAYS later
  assert.equal(yearFor({ day: 12, month: 1, at: 20 }, { line: '15.11.2026: rozmowa 12.01' }).year, 2027, `within ${AHEAD_DAYS} days ahead`);
  assert.equal(yearFor({ day: 12, month: 1 }, { line: 'x', updatedAt: '2026-11-15', field: 'meetings' }).year, 2027);
  // a full date further in the line is content, not the moment of writing
  assert.equal(yearFor({ day: 19, month: 10, at: 40 }, { line: 'evergreen — pierwotnie 26.09.2025, odświeżone 19.10', updatedAt: '2026-11-15' }).year, 2026);
  // nothing around it and long before the row was found: no sure year
  assert.equal(yearFor({ day: 1, month: 1, at: 2 }, { line: 'x 01.01', ...row }).certain, false, 'six weeks ahead, nothing announcing it: maybe last January');
  assert.equal(yearFor({ day: 15, month: 1 }, { line: 'x', updatedAt: '2026-12-20' }).certain, false, 'more than ten months back');
  assert.deepEqual(yearFor({ day: 1, month: 1 }, { line: 'x' }), { year: null, certain: false, from: null });
  // "21.01" in a note of a row last changed in November, nothing announcing it: last January, sure
  assert.deepEqual(yearFor({ day: 21, month: 1, at: 22 }, { line: 'Repost — pierwotnie 21.01.', updatedAt: '2026-11-20 10:00:00' }), { year: 2026, certain: true, from: 'row' });
});

test('the reported cases of a real log, as proposals: years from context, numbers left alone, ranges whole', () => {
  const job = { found_at: '2026-08-20 10:00:00', updated_at: '2026-11-15 09:00:00',
    notes: [
      'applied 08.09',
      'opis rozmowy 11.11',
      'kontakt (15.10)',
      'applied 27.10',
      'model Fable 5.2, stawka ok. 10.5-11.7k',
      'dostępność 27.08-26.09.',
    ].join('\n') };
  const p = proposeYears(job);
  assert.ok(p.every((x) => x.year === 2026 && x.certain), JSON.stringify(p.map((x) => [x.line, x.year, x.certain])));
  const out = applyYears(job, p).notes.split('\n');
  assert.deepEqual(out, [
    'applied 08.09.2026',
    'opis rozmowy 11.11.2026',
    'kontakt (15.10.2026)',
    'applied 27.10.2026',
    'model Fable 5.2, stawka ok. 10.5-11.7k',
    'dostępność 27.08.2026-26.09.2026.',
  ]);
  assert.equal(withYear('x 3.10 y', { day: 3, month: 10, at: 2, len: 4 }, 2026), 'x 03.10.2026 y');
});
