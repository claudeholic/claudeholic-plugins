// SPDX-License-Identifier: GPL-3.0-only
/**
 * crek-dates — dates in the pipeline's logs (communication, meetings, notes), read the same way by
 * every script (crek-silence.mjs: the silence count and the --fix-dates migration).
 *
 * A full date has its year: "DD.MM.YYYY", "D.M.YYYY" or "YYYY-MM-DD". A date without one is only
 * "DD.MM" / "D.MM" with a two-digit month, standing on its own: not glued to letters, digits or
 * other dots and commas, not followed by a unit ("3.5 roku", "22.5 USD", "10.5k"), not right after
 * a word that names a version ("Python 3.11", "k8s 1.11", "v2.10") or a time ("o 10.15"). A range
 * "27.08-26.09" gives both dates. Everything else — decimals, versions, amounts, IP addresses
 * ("10.10.1.1"), "1.11.6" — is no date.
 *
 * A year for a date without one comes from its context, never from a guess:
 *   1. the entry date of its own line (a log entry "DD.MM.YYYY: …" opens with the day it was
 *      written — a full date further in the line is content, not the moment of writing);
 *   2. else the entry date of the nearest earlier line of the same log (a date that itself opens
 *      a line is the next entry: the first such day on or after the one before — the log runs
 *      forward);
 *   3. else the row's updated_at (a line is never written after the row last changed).
 * A date in a log lies in the past of that moment, or at most NEAR_DAYS (45) after it — the latest
 * year with which it is not later — unless announced ahead (in `meetings`, or right after
 * "meeting", "deadline", "do", "odezwiemy się po" …): then up to AHEAD_DAYS (about three months)
 * later, an interview or a promised answer.
 * The year is certain when the date falls before its base or at most two weeks after it (further
 * only when announced), and — from 3 — not more than ten months before updated_at; otherwise
 * uncertain, for the user to decide.
 */

/** How far ahead of the moment a line was written a date in it may lie (an interview, "we will
 *  come back after …"): about three months. */
export const AHEAD_DAYS = 92;
/** How far ahead a date may lie without anything announcing it: a line is often updated a few days
 *  later ("the candidate replied 03.11" in an entry of 02.11), a posting "expires 08.11". */
export const NEAR_DAYS = 45;

const FULL_DMY = /(?<![\p{L}\p{N}.,])(\d{1,2})\.(\d{1,2})\.(\d{4})(?![\p{N}.,]\p{N}|\p{N})/gu;
const FULL_ISO = /(?<![\p{L}\p{N}.\-])(\d{4})-(\d{2})-(\d{2})(?![\p{N}]|-\d)/gu;
// Day 1–2 digits, month always 2; then a dot only when nothing numeric follows it.
const YEARLESS = /(?<![\p{L}\p{N}.,/:@])(\d{1,2})\.(\d{2})(?!\p{N}|[.,]\p{N}|\.\d{4})/gu;
/** A unit after the number: it was a quantity. */
const UNIT = /^\s*(?:%|k\b|tys|mln|zł|pln|usd|eur|gbp|chf|€|\$|£|roku|lat[a]?\b|years?|yrs?|months?|miesi|h\b|godz|hrs?\b|x\b|gb|mb|tb|ghz|mhz|cm|mm|km|kg|pkt|points?)/iu;
/** A word before the number that makes it a version, or a time. */
const VERSION_WORD = /(?:^|[\s(])(v|ver|version|wersj\p{L}*|release|python|py|java|jdk|jre|node(?:js)?|php|go|golang|ruby|rails|rust|k8s|kubernetes|kubectl|helm|terraform|ansible|postgres\p{L}*|psql|mysql|mariadb|redis|kafka|spark|scala|elastic\p{L}*|ubuntu|debian|rhel|centos|fedora|alma|rocky|windows|macos|ios|android|angular|react|vue|spring|django|flask|laravel|filament|net|tls|ssl|http|fable|opus|sonnet|haiku|claude|gpt|llama|gemini|mistral|chrome|firefox|safari|o|godz\.?|godzina|at|ok\.?|około|about|approx\.?|~)\s*$/iu;

const iso = (y, m, d) => {
  const dt = new Date(Date.UTC(+y, +m - 1, +d));
  return dt.getUTCFullYear() === +y && dt.getUTCMonth() === +m - 1 && dt.getUTCDate() === +d ? dt.toISOString().slice(0, 10) : null;
};
const addDays = (isoDate, n) => new Date(Date.parse(`${isoDate}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/** Every full date in a text: [{iso, at, len}]. */
export function fullDates(text) {
  const s = String(text ?? '');
  const out = [];
  for (const m of s.matchAll(FULL_DMY)) { const d = iso(m[3], m[2], m[1]); if (d) out.push({ iso: d, at: m.index, len: m[0].length }); }
  for (const m of s.matchAll(FULL_ISO)) { const d = iso(m[1], m[2], m[3]); if (d) out.push({ iso: d, at: m.index, len: m[0].length }); }
  return out.sort((a, b) => a.at - b.at);
}

/** The full dates of a text as YYYY-MM-DD, in order. */
export const logDates = (text) => fullDates(text).map((d) => d.iso);

/** Every date without a year in one line: [{day, month, at, len}]. */
export function yearlessDates(line) {
  const s = String(line ?? '');
  const out = [];
  for (const m of s.matchAll(YEARLESS)) {
    const day = Number(m[1]);
    const month = Number(m[2]);
    if (day < 1 || day > 31 || month < 1 || month > 12) continue;
    if (UNIT.test(s.slice(m.index + m[0].length))) continue;
    const before = s.slice(0, m.index);
    if (VERSION_WORD.test(before)) continue;
    // a range's second half after a decimal ("10.5-11.07", "2,5–3.10") is no date either; after a
    // date ("27.08-26.09") it is
    if (/(?<![\d.,])\d+[.,]\d(?!\d)\s*[-–]\s*$/.test(before) || /\d[.,]\d{3,}\s*[-–]\s*$/.test(before)) continue;
    out.push({ day, month, at: m.index, len: m[0].length });
  }
  return out;
}

/** Words just before a date that announce it ahead (a meeting, a deadline, "we will come back"). */
const AHEAD_CUE = /(?:spotkani\p{L}*|rozmow\p{L}*|interview|meeting|call|termin\p{L}*|deadline|until|do\b|odezw\p{L}*|wróc\p{L}*|wroc\p{L}*|after|po\b|w dniu|on\b|umówion\p{L}*|zaplanowan\p{L}*|scheduled|planned)[^.;\n]{0,25}$/iu;

/** The full date that opens a line (a log entry "DD.MM.YYYY: …", "YYYY-MM-DD …"), or null. */
export function entryDate(line) {
  const d = fullDates(line)[0];
  return d && /^\s*(?:[-*•]\s*)?$/.test(String(line).slice(0, d.at)) ? d.iso : null;
}

/**
 * The year of a date without one, from its context: {year, certain, from} — `from`: 'line' (the
 * entry date of its own line), 'earlier line' (the entry date of the nearest earlier line of the
 * log), 'row' (updated_at), or null. A date in a log is in the past of the moment it was written,
 * or at most NEAR_DAYS after it, unless announced ahead (in `meetings`, or after "meeting",
 * "deadline", "do", "odezwiemy się po" …): then up to AHEAD_DAYS later. Uncertain when more than
 * two weeks ahead of its base without an announcement, or — from the row — more than ten months
 * before updated_at.
 */
export function yearFor({ day, month, at = null, start = false }, { line = '', earlier = [], updatedAt = null, field = null } = {}) {
  const before = at == null ? '' : String(line).slice(0, at);
  // A date that opens its line is that line's own entry date: the log runs forward, so it is the
  // first such day on or after the entry date of the line before.
  if (start) {
    for (let i = earlier.length - 1; i >= 0; i--) {
      const e = entryDate(earlier[i]);
      if (!e) continue;
      for (let y = Number(e.slice(0, 4)); y <= Number(e.slice(0, 4)) + 1; y++) {
        const d = iso(y, month, day);
        if (d && d >= e) return { year: y, certain: true, from: 'earlier line' };
      }
    }
  }
  const ahead = field === 'meetings' || AHEAD_CUE.test(before);
  const pick = (base) => {
    const limit = addDays(base, ahead ? AHEAD_DAYS : NEAR_DAYS);
    for (let y = Number(base.slice(0, 4)) + 1; y > 1990; y--) {
      const d = iso(y, month, day);
      if (d && d <= limit) return { year: y, date: d };
    }
    return null;
  };
  // Ahead of its base by more than two weeks with nothing announcing it: it may as well be last
  // year's — uncertain.
  const sure = (p, base) => ahead || p.date <= addDays(base, 14);
  const own = entryDate(line);
  if (own) { const p = pick(own); if (p) return { year: p.year, certain: sure(p, own), from: 'line' }; }
  for (let i = earlier.length - 1; i >= 0; i--) {
    const e = entryDate(earlier[i]);
    if (e) { const p = pick(e); if (p) return { year: p.year, certain: sure(p, e), from: 'earlier line' }; }
  }
  const up = String(updatedAt ?? '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(up)) {
    const p = pick(up);
    if (p) return { year: p.year, certain: sure(p, up) && p.date >= addDays(up, -305), from: 'row' };
  }
  return { year: null, certain: false, from: null };
}

/** The line with one date without a year (at its position) given a year: "08.09" → "08.09.2026". */
export function withYear(line, { day, month, at, len }, year) {
  const s = String(line);
  return `${s.slice(0, at)}${String(day).padStart(2, '0')}.${String(month).padStart(2, '0')}.${year}${s.slice(at + len).replace(/^\.(?!\d)/, (dot) => dot)}`;
}
