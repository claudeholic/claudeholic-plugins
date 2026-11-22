#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
/**
 * crek-silence — applications the other side has gone quiet on, and what pipeline.silence_status
 * makes of them. Run at reviews and reports (report skill, reporting.md *Silent applications*).
 *
 *   node crek-silence.mjs --config crek.config.json                             # the list
 *   node crek-silence.mjs --config crek.config.json --apply 812,915 --confirmed # status + note
 *   node crek-silence.mjs --config crek.config.json --fix-dates                 # year-less dates
 *   node crek-silence.mjs --config crek.config.json --fix-dates --apply 812 [--year 812=2025] --confirmed
 *
 * Silence is no answer from the other side. A row is silent when its status is applied or
 * interview, no date lies ahead, and pipeline.silence_after_days (default 21) or more days have
 * passed since the LATER of: the other side's last word (response_date, a meeting, a `←` line or an
 * unmarked line of communication, a `←` line of notes), our application (applied_date) and a
 * material we sent (a `→` line: the application, a task or documents they asked for, answers).
 * Our reminder (a `↻` line) never restarts the count. A date ahead — a meeting, "← we will come back
 * to you after 01.12.2026" — holds the silence until that day, and the count starts from it.
 *
 * Dates have a full year ("DD.MM.YYYY" or "YYYY-MM-DD", anywhere in a line). The script never
 * guesses a year: a line of communication or notes opening with "DD.MM" without one, or such a
 * date anywhere in meetings, makes the row `undated` — listed with a warning, never changed by
 * --apply — until --fix-dates (a one-time migration of older logs; it touches year-less dates only,
 * inside lines too, never a date with its year) has given it a year: it proposes one from the row itself (the nearest dated line of the same log
 * before it, else after it, else found_at), marks the proposals it cannot be sure of, and writes
 * only with --apply <ids> --confirmed, after saving the fields as they were into
 * <config dir>/tmp/crek-backups/dates.<YYYYMMDD-HHMM>.json (0600). --year ID=YYYY sets the year of
 * an uncertain row's lines.
 *
 * --apply (without --fix-dates) sets pipeline.silence_status — rejected (a silent rejection: it
 * counts in criteria.blockers.exclude_rejecting_companies like any rejection) or closed (nobody's
 * no) — and appends to notes "DD.MM.YYYY: " + note.silent_rejection / note.silent_closed in
 * presentation.language. With keep (the default) nothing is written. A row that is not silent, or
 * has a date without a year, is refused, never changed. --confirmed is the session's word that it
 * read each row's log (a call nobody wrote down is not there).
 *
 * Output: one line per row (or --json). Exit 0; 1 — database error; 2 — usage.
 */
import { readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { pruneBackups } from './crek-migrations.mjs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDb, openDb, DbError } from './crek-db.mjs';
import { resolveLang, translator } from './crek-i18n.mjs';

export const DEFAULT_DAYS = 21;
const ACTIVE = new Set(['applied', 'interview']);

/** {days, status} from the config: pipeline.silence_after_days / silence_status (default 21 / keep). */
export function silencePolicy(cfg) {
  const p = cfg?.pipeline ?? {};
  const days = Number.isInteger(p.silence_after_days) && p.silence_after_days > 0 ? p.silence_after_days : DEFAULT_DAYS;
  const status = ['rejected', 'closed', 'keep'].includes(p.silence_status) ? p.silence_status : 'keep';
  return { days, status };
}

const iso = (y, m, d) => {
  const dt = new Date(Date.UTC(+y, +m - 1, +d));
  return dt.getUTCFullYear() === +y && dt.getUTCMonth() === +m - 1 && dt.getUTCDate() === +d ? dt.toISOString().slice(0, 10) : null;
};

const FULL_DMY = /(?<![\d.])(\d{1,2})\.(\d{1,2})\.(\d{4})(?!\d)/g;
const FULL_ISO = /(?<![\d-])(\d{4})-(\d{2})-(\d{2})(?!\d)/g;
/**
 * A date without a year: "DD.MM" not glued to other digits or dots, not followed by a year. At the
 * start of a line it is a date when a colon, a direction mark, a dash, a time or the end follows
 * ("18.11: call", "25.11 14:00 interview") — never "3.11 Python"; inside a line (meetings, and the
 * proposals of --fix-dates) any such pair that is not a quantity ("3.5 roku", "22.5 USD").
 */
const YEARLESS = /(?<![\d.,:/])(\d{1,2})\.(\d{1,2})(?![.\d,])/g;
const LINE_START = /^\s*(?:[-*•]\s*)?(\d{1,2})\.(\d{1,2})(?![.\d])(?=\s*(?::|→|←|↻|[-–—]|\d{1,2}[:.]\d{2}|$))/;
const QUANTITY = /^\s*(?:%|roku|lat[a]?|years?|yrs?|months?|miesi|k\b|tys|zł|pln|usd|eur|gbp|€|\$|h\b|godz|hr\b|x\b)/i;

/** Every full date written in a text (with its year), as YYYY-MM-DD. */
export function logDates(text) {
  const out = [];
  const s = String(text ?? '');
  for (const m of s.matchAll(FULL_DMY)) { const d = iso(m[3], m[2], m[1]); if (d) out.push(d); }
  for (const m of s.matchAll(FULL_ISO)) { const d = iso(m[1], m[2], m[3]); if (d) out.push(d); }
  return out;
}

const validDM = (d, m) => Number(m) >= 1 && Number(m) <= 12 && Number(d) >= 1 && Number(d) <= 31;

/**
 * Dates without a year in a log: [{line, index, at, day, month, start}] — `start` when the date opens
 * the line (the log's own date), else a date inside it; with `anywhere: false` only the first kind.
 */
export function undatedLines(text, { anywhere = false } = {}) {
  const out = [];
  String(text ?? '').split('\n').forEach((line, index) => {
    const m = LINE_START.exec(line);
    if (m && validDM(m[1], m[2])) out.push({ line, index, at: line.indexOf(`${m[1]}.${m[2]}`), day: Number(m[1]), month: Number(m[2]), start: true });
    if (!anywhere) return;
    for (const x of line.matchAll(YEARLESS)) {
      if (m && x.index === line.indexOf(`${m[1]}.${m[2]}`)) continue;
      if (!validDM(x[1], x[2]) || QUANTITY.test(line.slice(x.index + x[0].length))) continue;
      out.push({ line, index, at: x.index, day: Number(x[1]), month: Number(x[2]), start: false });
    }
  });
  return out;
}

const MARK = /^\s*(?:[-*•]\s*)?(?:\d{1,2}\.\d{1,2}\.\d{4}|\d{4}-\d{2}-\d{2})\s*:?\s*(→|←|↻)/;
const markOf = (line) => MARK.exec(line)?.[1] ?? null;

/**
 * The dates that restart the count, from a row's logs:
 *   - theirs: response_date, every meeting, every line of `communication` that is not ours (`←`,
 *     and an unmarked line of an older log — on the side of waiting), a `←` line of `notes`;
 *   - ours: applied_date and a `→` line of `communication` — an application sent, a material the
 *     company asked for, answers to its questions;
 *   - never: a `↻` line (our reminder, a follow-up).
 * Every full date in such a line counts, also one ahead ("← we will get back to you after
 * 01.12.2026"): a date ahead holds the silence until that day, and the count starts from it.
 */
export function restartDates(job) {
  const out = [job.response_date, job.applied_date, ...logDates(job.meetings)];
  for (const line of String(job.communication ?? '').split('\n')) if (markOf(line) !== '↻') out.push(...logDates(line));
  for (const line of String(job.notes ?? '').split('\n')) if (markOf(line) === '←') out.push(...logDates(line));
  return out.map((d) => String(d ?? '').slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
}

/** Dates of contact from the other side in a row's logs (kept for callers; see restartDates). */
export function contactDates(job) {
  const out = [];
  for (const line of String(job.communication ?? '').split('\n')) { const k = markOf(line); if (k !== '→' && k !== '↻') out.push(...logDates(line)); }
  for (const line of String(job.notes ?? '').split('\n')) if (markOf(line) === '←') out.push(...logDates(line));
  return out;
}

const dayDiff = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

/** {silent, last, days, reason, undated} for one row on `today` (YYYY-MM-DD). */
export function silenceOf(job, { days = DEFAULT_DAYS, today }) {
  const status = String(job.status ?? '').toLowerCase();
  if (!ACTIVE.has(status)) return { silent: false, reason: `status ${status || '—'}` };
  const dates = restartDates(job);
  const ahead = dates.filter((d) => d > today).sort();
  if (ahead.length) return { silent: false, undated: 0, last: ahead[ahead.length - 1], days: 0, reason: `a date ahead (${dmy(ahead[0])}: a meeting or a date the company gave) — silence waits for it` };
  // A date without a year: at the start of any log line, or anywhere in `meetings` (a meeting
  // "on 25.11 at 14:00" may lie ahead) — never guessed, so the row is never closed for silence.
  const undated = undatedLines(job.communication).length + undatedLines(job.notes).length
    + undatedLines(job.meetings, { anywhere: true }).length;
  const start = dates.length ? dates : [String(job.found_at ?? '').slice(0, 10)].filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  if (!start.length) return { silent: false, undated, reason: 'no date to go by' };
  // The later of: the other side's last word, our application or a material we sent.
  const last = start.reduce((a, b) => (b > a ? b : a));
  const quiet = dayDiff(last, today);
  const silent = quiet >= days;
  if (undated && silent) {
    return { silent: false, undated, last, days: quiet, reason: `${undated} date(s) without a year in the logs — never guessed; give them a year first (--fix-dates)` };
  }
  return { silent, undated, last, days: quiet, reason: silent ? `no word from the other side for ${quiet} days (since ${dmy(last)})` : `last restart of the count ${quiet} days ago` };
}

/**
 * Years for the year-less dates of one row (only those: a date with its year is never touched):
 * per field, each gets the year of the nearest dated line before it (certain when that date is not
 * later in the year — the log runs forward), else the nearest after it (certain when not earlier),
 * else found_at's year (uncertain). A date inside a line is always uncertain (it may be a number).
 * Returns [{field, index, at, line, day, month, year, certain, start, fixed}].
 */
export function proposeYears(job) {
  const out = [];
  const foundYear = Number(String(job.found_at ?? job.updated_at ?? '').slice(0, 4)) || null;
  for (const field of ['communication', 'meetings', 'notes']) {
    const lines = String(job[field] ?? '').split('\n');
    const dated = lines.map((l) => logDates(l)[0] ?? null);
    for (const u of undatedLines(job[field], { anywhere: true })) {
      const md = `${String(u.month).padStart(2, '0')}-${String(u.day).padStart(2, '0')}`;
      let year = null;
      let certain = false;
      for (let i = u.index - 1; i >= 0 && year == null; i--) if (dated[i]) { year = Number(dated[i].slice(0, 4)); certain = dated[i].slice(5) <= md; if (!certain) year += 1; }
      if (year == null) for (let i = u.index + 1; i < lines.length && year == null; i++) if (dated[i]) { year = Number(dated[i].slice(0, 4)); certain = dated[i].slice(5) >= md; if (!certain) year -= 1; }
      if (year == null) { year = foundYear; certain = false; }
      if (!u.start) certain = false;
      out.push({ field, index: u.index, at: u.at, line: u.line, day: u.day, month: u.month, year, certain, start: u.start,
        fixed: year ? withYear(u.line, u, year) : null });
    }
  }
  return out;
}

/** The line with one year-less date (at its position) given a year. */
function withYear(line, u, year) {
  const at = u.at;
  const len = line.slice(at).match(/^\d{1,2}\.\d{1,2}/)[0].length;
  return `${line.slice(0, at)}${String(u.day).padStart(2, '0')}.${String(u.month).padStart(2, '0')}.${year}${line.slice(at + len)}`;
}

/**
 * The row's fields with the proposals applied. `year` (from --year) is used only for the uncertain
 * proposals: a year the script was sure of is never replaced, a date with a year never touched.
 */
export function applyYears(job, proposals, { year = null } = {}) {
  const fields = {};
  for (const field of ['communication', 'meetings', 'notes']) {
    const mine = proposals.filter((p) => p.field === field).sort((a, b) => b.index - a.index || b.at - a.at);
    if (!mine.length) continue;
    const lines = String(job[field]).split('\n');
    for (const p of mine) {
      const y = p.certain ? p.year : (year ?? null);
      if (!y) continue;
      lines[p.index] = withYear(lines[p.index], p, y);
    }
    fields[field] = lines.join('\n');
  }
  return fields;
}

const dmy = (isoDate) => `${isoDate.slice(8, 10)}.${isoDate.slice(5, 7)}.${isoDate.slice(0, 4)}`;

/** The note appended by --apply, in the presentation language. */
export function silenceNote(t, status, { last, days, today }) {
  const key = status === 'rejected' ? 'note.silent_rejection' : 'note.silent_closed';
  return `${dmy(today)}: ${t(key, { since: dmy(last).slice(0, 5), weeks: Math.floor(days / 7) })}`;
}

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function usage(msg) {
  if (msg) console.error(`error: ${msg}`);
  console.error(`usage: node crek-silence.mjs --config crek.config.json [--apply ID,ID,... --confirmed] [--today YYYY-MM-DD] [--lang L] [--json]
       node crek-silence.mjs --config crek.config.json --fix-dates [--apply ID,ID,... [--year ID=YYYY]... --confirmed] [--json]

  (no --apply)   list applied / interview rows with no word from the other side for
                 pipeline.silence_after_days (default ${DEFAULT_DAYS}) days, counted from the later of their last
                 contact, our application or a material we sent (never from a reminder, "↻")
  --apply IDS --confirmed
                 set pipeline.silence_status (rejected | closed) on these rows, with a dated note;
                 with keep nothing is written. --confirmed: the session read each row's
                 communication and found no contact from the other side since the date listed
  --fix-dates    the dates without a year in communication / meetings / notes, with a proposed
                 year (certain or not); a date with its year is never touched
  --fix-dates --apply IDS --confirmed [--year ID=YYYY]
                 write the proposals of these rows (a backup of the fields first); --year gives
                 the year of a row's uncertain dates only`);
  process.exit(2);
}

async function main(argv) {
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') opt.config = argv[++i];
    else if (a === '--apply') opt.apply = String(argv[++i] ?? '').split(/[\s,]+/).filter(Boolean).map(Number);
    else if (a === '--today') opt.today = argv[++i];
    else if (a === '--confirmed') opt.confirmed = true;
    else if (a === '--fix-dates') opt.fixDates = true;
    else if (a === '--year') {
      const m = /^(\d+)=(\d{4})$/.exec(String(argv[++i] ?? ''));
      if (!m) usage('--year takes ID=YYYY, e.g. --year 812=2026');
      (opt.years ??= {})[Number(m[1])] = Number(m[2]);
    }
    else if (a === '--lang') opt.lang = argv[++i];
    else if (a === '--json') opt.json = true;
    else if (a === '-h' || a === '--help') usage();
    else usage(`unknown option ${a}`);
  }
  if (!opt.config) usage('--config is required');
  if (opt.apply && !opt.apply.every((n) => Number.isInteger(n) && n > 0)) usage('--apply takes row ids, e.g. --apply 812,915');
  if (opt.apply && !opt.confirmed && !opt.fixDates) usage('--apply needs --confirmed: first read the communication of each row and keep only those with no contact from the other side since the date listed (a call or an e-mail nobody wrote down is not in the logs)');
  if (opt.today && !/^\d{4}-\d{2}-\d{2}$/.test(opt.today)) usage('--today takes YYYY-MM-DD');
  let cfg;
  try { cfg = JSON.parse(readFileSync(resolve(opt.config), 'utf8')); } catch (err) { usage(`cannot read ${opt.config}: ${err.message}`); }
  const policy = silencePolicy(cfg);
  const today = opt.today ?? localToday();
  const t = translator(resolveLang(opt.lang ?? process.env.CREK_LANG ?? cfg.presentation?.language));
  const where = resolveDb({ config: opt.config });
  const pipe = await openDb(where.db, { baseDir: where.baseDir });
  if (opt.fixDates) {
    try { await fixDates(pipe, opt, cfg); } finally { await pipe.close(); }
    return;
  }
  try {
    const rows = [];
    if (!opt.apply) {
      for (const j of [...await pipe.listJobs({ status: 'applied' }), ...await pipe.listJobs({ status: 'interview' })]) {
        const s = silenceOf(j, { days: policy.days, today });
        if (s.silent || (s.undated && s.days >= policy.days)) {
          rows.push({ id: Number(j.id), title: j.title, company: j.hiring_company || j.agency || null, status: j.status, last: s.last, days: s.days,
            becomes: s.silent ? policy.status : null, warning: s.undated && !s.silent ? s.reason : null });
        }
      }
      rows.sort((a, b) => a.last.localeCompare(b.last));
    } else {
      for (const id of opt.apply) {
        const j = await pipe.getJob(id);
        if (!j) { rows.push({ id, refused: 'no such row' }); continue; }
        const s = silenceOf(j, { days: policy.days, today });
        if (!s.silent) { rows.push({ id, title: j.title, refused: `not silent: ${s.reason}` }); continue; }
        if (policy.status === 'keep') { rows.push({ id, title: j.title, last: s.last, days: s.days, kept: true }); continue; }
        const note = silenceNote(t, policy.status, { last: s.last, days: s.days, today });
        await pipe.updateJob(id, { status: policy.status });
        await pipe.appendJob(id, 'notes', note);
        rows.push({ id, title: j.title, company: j.hiring_company || j.agency || null, from: j.status, status: policy.status, last: s.last, days: s.days, note });
      }
    }
    if (opt.json) { console.log(JSON.stringify({ policy, today, rows }, null, 1)); return; }
    if (!rows.length) { console.log(`no silent applications (${policy.days} days, silence_status ${policy.status})`); return; }
    for (const r of rows) {
      if (r.refused) console.log(`#${r.id} | ${r.title ?? '—'} | refused — ${r.refused}`);
      else if (r.note) console.log(`#${r.id} | ${r.title ?? '—'} | ${r.company ?? '—'} | ${r.from} → ${r.status} | ${r.note}`);
      else if (r.warning) console.log(`#${r.id} | ${r.title ?? '—'} | ${r.company ?? '—'} | ${r.status} | last ${dmy(r.last)} (${r.days} days) | warning: ${r.warning}`);
      else console.log(`#${r.id} | ${r.title ?? '—'} | ${r.company ?? '—'} | ${r.status ?? 'kept'} | last ${dmy(r.last)} (${r.days} days)${r.kept ? ' | silence_status keep — not changed' : ` | would become ${r.becomes}`}`);
    }
  } finally {
    await pipe.close();
  }
}

/** --fix-dates: the one-time migration of year-less dates in older logs. */
async function fixDates(pipe, opt, cfg) {
  const all = await pipe.listJobs();
  const rows = all.map((j) => ({ job: j, proposals: proposeYears(j) })).filter((r) => r.proposals.length);
  if (!opt.apply) {
    const out = rows.map(({ job, proposals }) => ({ id: Number(job.id), title: job.title, proposals: proposals.map(({ field, line, year, certain, fixed }) => ({ field, line, year, certain, fixed })) }));
    if (opt.json) { console.log(JSON.stringify({ rows: out }, null, 1)); return; }
    if (!out.length) { console.log('no dates without a year'); return; }
    for (const r of out) for (const p of r.proposals) console.log(`#${r.id} | ${p.field} | ${p.certain ? 'certain  ' : 'UNSURE   '} | ${p.line.trim()} → ${p.fixed?.trim() ?? '(no year to propose — --year ' + r.id + '=YYYY)'}`);
    console.log('\nshow these to the user; then --fix-dates --apply <ids> [--year ID=YYYY] --confirmed writes them (a backup first)');
    return;
  }
  if (!opt.confirmed) usage('--fix-dates --apply needs --confirmed: the user has seen the proposals (and chose the years of the uncertain ones with --year ID=YYYY)');
  const chosen = rows.filter((r) => opt.apply.includes(Number(r.job.id)));
  const before = chosen.map(({ job }) => ({ id: job.id, communication: job.communication ?? null, meetings: job.meetings ?? null, notes: job.notes ?? null }));
  const bdir = join(dirname(resolve(opt.config)), 'tmp', 'crek-backups');
  mkdirSync(bdir, { recursive: true, mode: 0o700 });
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  let bfile = join(bdir, `dates.${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}.json`);
  for (let i = 2; existsSync(bfile); i++) bfile = bfile.replace(/(-\d+)?\.json$/, `-${i}.json`);
  writeFileSync(bfile, `${JSON.stringify(before, null, 1)}\n`, { mode: 0o600 });
  chmodSync(bfile, 0o600);
  pruneBackups(bdir, 'dates.');
  console.log(`backup: ${bfile}`);
  for (const { job, proposals } of chosen) {
    const y = opt.years?.[Number(job.id)] ?? null;
    if (!y && proposals.some((p) => !p.certain)) { console.log(`#${job.id} | refused — uncertain years: give --year ${job.id}=YYYY (used for the uncertain ones only; the certain ones keep their year)`); continue; }
    const fields = applyYears(job, proposals, { year: y });
    await pipe.updateJob(job.id, fields);
    console.log(`#${job.id} | ${proposals.length} date(s) given a year`);
  }
  void cfg;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`error: ${err instanceof DbError ? err.message : err.stack ?? err}`);
    process.exit(1);
  });
}
