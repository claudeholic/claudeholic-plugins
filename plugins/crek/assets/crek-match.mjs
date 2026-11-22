#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
/**
 * crek-match — "have we seen this role before?" for a batch of freshly found postings.
 *
 *   echo '[{"title":"Platform Engineer (Kubernetes)","agency":"Initech"}]' \
 *     | node crek-match.mjs --config ../crek.config.json
 *
 * The same role reaches us through three agencies under three names, with three different
 * URLs — matching on links finds nothing. What does work is reading the handful of archive
 * entries that live in the same corner of the pipeline, which is what this script produces:
 * for every candidate, the closest entries as one line each, with id, status and date.
 *
 * It deliberately returns no verdict. Recognising "payment-gateway migration for a retail bank —
 * that is the Contoso client from an earlier entry" is the reader's job; the script only guarantees the
 * material always lands in front of them, including when nobody thought to go looking.
 *
 * Two kinds of hit are marked: `!!` — same canonical URL, posting reference number or ATS
 * application-form id (a duplicate); `!` — likely the same posting (same agency, same normalised title, overlapping
 * rate), or a shared URL that does not prove it (the same URL under two different companies, or
 * the same ATS form address without a shared posting id), or a nofluffjobs city page of what looks like the
 * same posting (same title-and-company slug, another city or region — NFJ gives every place of a
 * posting its own URL; the posting reference, kind "nofluffjobs", proves it). Everything else is unmarked material. Hits on an entry with status `skipped` (set aside
 * without review — no decision by the candidate) get `~~` / `~` instead, so a match against it is
 * never read as "duplicate" or "already declined": such a posting is presented as new. Hits on
 * an entry with status `closed` (the employer stopped taking applications) lead their reason with
 * "previously closed": the same posting found active again has reopened.
 *
 * Reference numbers and form ids (crek-refs.mjs) are read on both sides: from the candidate's
 * `ref` / `refs`, its URLs and its posting text, and from every archive row's description (its
 * "REF:" line), notes, communication, apply_url, source_url and posting_text — normalised, so
 * "JOB-7K2QX" in a LinkedIn body meets "Nr oferty JOB-7K2QX" in an application log. A short purely
 * numeric id (Traffit form 48213, a site id like 10042) counts as a duplicate only together with the same
 * company: such numbers repeat across ATS tenants. A number found only in rows' posting_text is
 * checked against a template barrier: when it is in the posting_text of more than
 * TEMPLATE_REF_TITLES rows with different titles, it is an agency's or a board's footer (a
 * registry number, a privacy-clause id) and counts as a weak hint (`match.ref_template`), never `!!`.
 *
 * Posting text (jobs.posting_text, "CREK posting text", crek-posting-format.mjs) is compared in its
 * plain form only (toPlain: no **bold**, lists, headings, table bars), so formatting never changes a
 * number, a shingle or a score. The candidate's text is, in this order: the "text_file" written by
 * crek-posting-text.mjs capture (its JSON "text", or a plain .txt), its "text", or — given only an
 * "id" — that row's posting_text. A text shorter than BODY.minChars counts for reference numbers only
 * (an excerpt is not the posting). With a text on both sides:
 *   - body similarity: 5-word shingles; shingles in more than BODY.templateShare of the archive rows
 *     with a text (at least BODY.templateMinRows) are a template (privacy clause, "about us", a
 *     board's footer) and left out; containment |A∩B| / min(|A|,|B|) — an agency wraps the client's
 *     text in its own intro and footer. At or above BODY.sameBody (and enough shingles on both
 *     sides) it is `!` "most likely the same posting" (`match.same_body`) — never a duplicate.
 *   - the same URL with a different text (posting key, crek-posting-format postingKey) is a new
 *     posting at an address that was reused: `!` `match.same_url_other_text`, not `!!`. A shared
 *     reference number or form id stays `!!` whatever the texts say.
 *   - same_text / unchanged / reuse_score (--json): a hard hit on a `new` or `skipped` row with the
 *     same text and the same rate keeps that row's match_score — no deep read needed
 *     (`match.unchanged_reuse_score`); a changed one says what changed.
 * Everything text-based is computed lazily (only when some candidate has a text, or refs) and once
 * per process per row, so a full archive of copies costs a second or two, not a deep read.
 *
 * Token weights come from the pipeline itself rather than from any word list: a token's weight
 * is inverse to how many archived titles contain it, so "engineer" (half the rows) counts for
 * almost nothing while "zephyr" (a few rows) counts for a lot. Nothing to standardise, nothing
 * to maintain — the archive says what is rare in it.
 *
 * The pipeline is read through crek-db.mjs (sqlite, mysql or http-api — db.backend in the config),
 * fresh on every run (listJobs({postingText: true}); a database without the column gives rows
 * without it, which simply have no text): no cache, so a row recorded a minute ago is always seen. Used as a module,
 * matchCandidates() takes rows already loaded (crek-dedupe-check hands over its own), and the pure
 * helpers (sameTitle, likelySamePosting, ...) are exported for the tests.
 *
 * Requires Node >= 22 (>= 22.13 for the sqlite backend).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractRefs, explicitRefs, urlRefs, sameRef, isWeakRef, fmtRef, normRef, sameUrlPosting, atsOf,
  nfjPlaceVariant, POSTING_ID_KINDS,
} from './crek-refs.mjs';
import { resolveDb, openDb, DbError } from './crek-db.mjs';
import { toPlain, postingKey, compareTexts, SAME_POSTING, UNSURE_POSTING } from './crek-posting-format.mjs';
import { resolveLang, translator } from './crek-i18n.mjs';

export const DEFAULT_TOP = 8;

// Messages follow presentation.language; main() sets it, module users may call setLanguage().
let t = translator(resolveLang(undefined));
export function setLanguage(value) { t = translator(resolveLang(value)); }

function usage(msg) {
  if (msg) console.error(`error: ${msg}`);
  console.error(`usage: node crek-match.mjs [options] < candidates.json

  --config <path>     crek.config.json: the pipeline (db) and presentation.language
  --lang <code|name>  output language ("pl", "en", "Polish", ...). Order: --lang, then
                      env CREK_LANG, then the config; default "pl", unknown -> "en"
  --api <url>         read an http-api directly instead of the config's db (token: env
                      CREK_TOKEN; basic auth: env CREK_AUTH)
  --auth <user:pass>  basic auth for --api on the command line — visible in ps; prefer CREK_AUTH
  --candidates <path> read candidates from a file instead of stdin
  --top <n>           entries listed per candidate (default ${DEFAULT_TOP})
  --json              machine-readable output

Candidates: a JSON array of objects. Only "title" is required.
  {"title": "...", "company": "...", "agency": "...", "tech": ["..."],
   "url": "...", "apply_url": "...", "ref": "JOB-7K2QX", "location": "...",
   "salary": {"min": 24000, "max": 32000, "unit": "month"}}
  Optional: "id" (the candidate's own pipeline row — never matched against itself),
  "refs": ["JOB-7K2QX", "traffit:48213", "nofluffjobs:QX7KD2PA"], "apply_urls": ["..."],
  "urls": ["..."] (other addresses of the same posting — on nofluffjobs the pages of its
  other cities), "text": "posting body" (reference numbers and body similarity),
  "text_file": "<path>" (the file crek-posting-text.mjs capture wrote: its JSON "text", "url",
  "urls"; or a plain .txt) — wins over "text"; with neither, an "id" brings that row's
  posting_text. Texts are compared in plain form (formatting ignored); one under
  ${BODY.minChars} characters gives reference numbers only.

Marks: !! same URL (and not a different text), reference number, posting number or form id;
  !  likely the same posting, another NFJ city page, a URL that proves nothing, the same text
     (>= ${Math.round(BODY.sameBody * 100)}% shared, templates aside) or the same URL with another text;
  ~~ / ~ the same against a skipped entry. --json adds per match body_similarity, same_body,
  same_url_other_text, same_text, unchanged, reuse_score and template_refs.`);
  process.exit(2);
}

// ---------------------------------------------------------------- text handling

// Fold Polish diacritics: the same posting is "Inżynier" on one board and "Inzynier" on another.
const FOLD = { ą: 'a', ć: 'c', ę: 'e', ł: 'l', ń: 'n', ó: 'o', ś: 's', ź: 'z', ż: 'z' };

// Grammatical filler only. Everything domain-related ("engineer", "senior", "devops") is left
// in and weighted down by the archive itself — a stop list of job words would need maintaining
// and would differ per market.
const STOP = new Set([
  'the', 'and', 'for', 'with', 'from', 'our', 'you', 'your',
  'oraz', 'dla', 'lub', 'przez', 'nasz', 'jako',
]);

function tokenize(text) {
  if (!text) return [];
  const folded = String(text).toLowerCase().replace(/[ąćęłńóśźż]/g, (c) => FOLD[c]);
  return [...new Set(
    folded.split(/[^a-z0-9+#.]+/).filter((t) => t.length >= 3 && !STOP.has(t)),
  )];
}

function techList(value) {
  if (!value) return [];
  let list = value;
  if (typeof value === 'string') {
    try { list = JSON.parse(value); } catch { list = value.split(/[,;|]/); }
  }
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((t) => String(t).toLowerCase().trim()).filter(Boolean))];
}

// ---------------------------------------------------------------- "likely the same posting"

// One agency often posts the same role on several boards: different URL, no visible reference
// number, a title that differs only in a trailing tech list or a gender suffix. Same agency + same
// normalised title + overlapping rate is almost certainly the same posting, not just the same
// client — it is flagged `!` (not a duplicate: the user decides, but the suggestion is skip).

function fold(text) {
  return String(text ?? '').toLowerCase().replace(/[ąćęłńóśźż]/g, (c) => FOLD[c]);
}

/** Lowercase, folded, punctuation-free words. */
function words(text) {
  return fold(text).replace(/[^a-z0-9+#]+/g, ' ').trim();
}

// "(m/f/d)", "(k/m)", "(w/m/d)", "m/w/x", "(she/he/they)" — never "(AI/ML)".
const GENDER = '(?:m|f|k|d|w|x|div|all|he|she|they|him|her|them)';
const GENDER_RE = new RegExp(
  `\\(?\\s*\\b${GENDER}\\b\\s*(?:[/|,*]\\s*\\b${GENDER}\\b\\s*)+\\)?`, 'gi');
// Everything after the first " — ", " – ", " - " or "|" is usually a tech list or a location.
const SUFFIX_RE = /\s+[—–-]\s+|\s*\|\s*/;

/** Normalised forms of a title: {full, head} — head is the part before a trailing suffix. */
function titleForms(title) {
  const ungendered = fold(title).replace(GENDER_RE, ' ');
  const full = words(ungendered);
  const head = words(ungendered.split(SUFFIX_RE)[0]);
  return { full, head: head.split(' ').length >= 2 ? head : null };
}

function containsWords(longer, shorter) {
  return shorter.split(' ').length >= 2 && ` ${longer} `.includes(` ${shorter} `);
}

function sameTitle(a, b) {
  const fa = titleForms(a);
  const fb = titleForms(b);
  if (!fa.full || !fb.full) return false;
  if (fa.full === fb.full) return true;
  if (fa.head && fb.head && fa.head === fb.head) return true;
  if (fa.head && fa.head === fb.full) return true;
  if (fb.head && fb.head === fa.full) return true;
  return containsWords(fa.full, fb.full) || containsWords(fb.full, fa.full);
}

const LEGAL = new Set(['sp', 'z', 'o', 'oo', 's', 'a', 'sa', 'spa', 'sro', 'gmbh', 'ag', 'ltd',
  'limited', 'inc', 'llc', 'plc', 'bv', 'nv', 'co', 'corp', 'group', 'poland', 'polska']);
// Placeholder names that say nothing about who is hiring.
const PLACEHOLDER = new Set(['klient', 'client', 'nieujawniony', 'nieujawniona', 'undisclosed',
  'confidential', 'poufny', 'unknown', 'brak', 'none', 'n', 'a']);

/** Normalised company name: no parenthesised notes, no legal form; null for placeholders. */
function companyName(name) {
  const tokens = words(fold(name).replace(/\([^)]*\)/g, ' ')).split(' ')
    .filter((w) => w && !LEGAL.has(w));
  if (!tokens.length || tokens.every((w) => PLACEHOLDER.has(w))) return null;
  return tokens.join(' ');
}

function sameCompany(candidate, job) {
  const a = [candidate.agency, candidate.company].map(companyName).filter(Boolean);
  const b = [job.agency, job.hiring_company].map(companyName).filter(Boolean);
  return a.some((x) => b.some((y) => x === y
    || ` ${x} `.includes(` ${y} `) || ` ${y} `.includes(` ${x} `)));
}

/** Both sides name who is hiring (agency or company, placeholders aside) and the names differ. */
function otherCompany(candidate, job) {
  const a = [candidate.agency, candidate.company].map(companyName).filter(Boolean);
  const b = [job.agency, job.hiring_company].map(companyName).filter(Boolean);
  return a.length > 0 && b.length > 0 && !sameCompany(candidate, job);
}

/** Company and agency names of both sides in nofluffjobs slug form, longest first: every leading
 *  part of the name, so "Tailspin Group Sp. z o.o." gives "tailspin-group-sp-z-o-o", …, "tailspin-group", "tailspin"
 *  (NFJ keeps some legal words in the slug and drops others). */
function companySlugs(candidate, job) {
  const out = new Set();
  for (const name of [candidate.agency, candidate.company, job.agency, job.hiring_company]) {
    if (!companyName(name)) continue; // placeholders ("klient nieujawniony") name nobody
    const tokens = words(fold(name).replace(/\([^)]*\)/g, ' ')).split(' ').filter(Boolean);
    for (let k = tokens.length; k >= 1; k--) {
      if (tokens.slice(0, k).some((w) => !LEGAL.has(w))) out.add(tokens.slice(0, k).join('-'));
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/** Addresses of the candidate's posting: its URL, every alternative address, the apply target. */
function candidateUrls(candidate) {
  const file = candidate._file ?? {};
  return [...new Set([candidate.url, ...(Array.isArray(candidate.urls) ? candidate.urls : []), candidate.apply_url,
    file.url, file.canonical_url, ...(Array.isArray(file.urls) ? file.urls : [])].filter(Boolean))];
}

function companyLabel(...names) {
  return names.map((n) => String(n ?? '').trim()).filter(Boolean).join(' / ') || '-';
}

/** A rate range in per-hour terms, so a monthly and an hourly posting can be compared. */
const PER_HOUR = { hour: 1, day: 1 / 8, month: 1 / 168, year: 1 / (12 * 168) };

function hourly(range) {
  if (!range) return null;
  const k = PER_HOUR[String(range.unit ?? 'hour').toLowerCase()] ?? 1;
  const min = range.min ?? range.max;
  const max = range.max ?? range.min;
  return min == null ? null : { min: min * k, max: max * k };
}

/** "overlap" | "missing" (one side has no rate) | null (rates differ: not the same posting). */
function likelySamePosting(candidate, job) {
  if (!sameCompany(candidate, job) || !sameTitle(candidate.title, job.title)) return null;
  const a = hourly(candidate.salary);
  const b = hourly(jobSalary(job));
  if (!a || !b) return 'missing';
  return a.min <= b.max + 0.5 && b.min <= a.max + 0.5 ? 'overlap' : null;
}

/** Inverse document frequency over the archive — a token common here is worth little. */
function buildIdf(documents) {
  const df = new Map();
  for (const tokens of documents) {
    for (const t of tokens) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const n = documents.length || 1;
  return (token) => Math.log((n + 1) / ((df.get(token) ?? 0) + 1));
}

// ---------------------------------------------------------------- scoring

function salaryOverlap(a, b) {
  if (!a || !b) return false;
  const [aMin, aMax] = [a.min ?? a.max, a.max ?? a.min];
  const [bMin, bMax] = [b.min ?? b.max, b.max ?? b.min];
  if (aMin == null || bMin == null) return false;
  return aMin <= bMax && bMin <= aMax;
}

function jobSalary(job) {
  if (job.salary_min_hour || job.salary_max_hour) {
    return { min: job.salary_min_hour, max: job.salary_max_hour, unit: 'hour' };
  }
  if (job.salary_min_month || job.salary_max_month) {
    return { min: job.salary_min_month, max: job.salary_max_month, unit: 'month' };
  }
  return null;
}

// ---------------------------------------------------------------- posting text

/**
 * Thresholds of the text comparisons.
 *   sameBody 0.8 — containment of the client's text: the same posting re-posted by another agency
 *     (own intro and footer around it) or edited (a rate, a line) stays well above it; two postings
 *     of one client from one agency share the "about us" and the benefits but not the duties and the
 *     requirements, which keeps them around 0.3–0.6.
 *   templateShare 0.02 / templateMinRows 3 — a 5-word shingle in more than 2% of the rows with a
 *     text (and in more than 3 rows: a small archive has no 2%) is boilerplate.
 *   minShingles 15 — under ~20 words left after the templates, a percentage means nothing.
 *   minChars 200 — a text this short is an excerpt (an "og:image" line, one paragraph), not the
 *     posting: it gives reference numbers only. crek-posting-text.mjs refuses copies under ~300.
 *   samePosting 0.95 — the same URL with a text this close to the row's copy is the same posting
 *     after an edit (a rate, a line, a typo): a hard hit when the
 *     company is the same, or when the companies differ but there is a sign of one client behind
 *     two intermediaries (sameClient). Between sameBody and this — unsure: `!`, the user decides.
 */
export const BODY = { k: 5, sameBody: UNSURE_POSTING, samePosting: SAME_POSTING, templateShare: 0.02, templateMinRows: 3, minShingles: 15, minChars: 200 };

/**
 * A sign that two intermediaries recruit for one client: the same hiring company named on both
 * sides, or a company of one side (hiring company or agency, placeholders aside) named in the
 * other side's text.
 */
export function sameClient(candidate, job, candPlain = candidate._text?.info?.plain ?? '', jobPlain = jobText(job)?.plain ?? '') {
  const a = companyName(candidate.company);
  const b = companyName(job.hiring_company);
  if (a && b && (a === b || ` ${a} `.includes(` ${b} `) || ` ${b} `.includes(` ${a} `))) return true;
  const inText = (name, plain) => {
    const n = companyName(name);
    return Boolean(n && plain && ` ${words(plain)} `.includes(` ${n} `));
  };
  return [candidate.company, candidate.agency].some((n) => inText(n, jobPlain))
    || [job.hiring_company, job.agency].some((n) => inText(n, candPlain));
}
/** A number in the posting_text of more than this many rows with different titles is a footer. */
export const TEMPLATE_REF_TITLES = 3;
const REUSE_STATUSES = new Set(['new', 'skipped']);

/** Read the file crek-posting-text.mjs capture wrote ({url, canonical_url, urls, title, text, …})
 *  or a plain text file. Throws when it cannot be read or has no text. */
export function readTextFile(path) {
  const raw = readFileSync(path, 'utf8');
  if (/\.json$/i.test(path) || /^\s*\{/.test(raw)) {
    let data;
    try { data = JSON.parse(raw); } catch (err) { throw new Error(`${path}: not valid JSON (${err.message})`); }
    if (typeof data?.text !== 'string') throw new Error(`${path}: no "text" in the file`);
    return { text: data.text, url: data.url, canonical_url: data.canonical_url, urls: data.urls, title: data.title };
  }
  return { text: raw };
}

/** Plain-form analysis of one posting text, shared by every comparison (cached per row). */
class TextInfo {
  constructor(raw) {
    this.plain = toPlain(raw);
    this.body = this.plain.length >= BODY.minChars; // long enough to stand for the posting
  }
  /** crek-posting-format postingKey: the same for the same text whatever its formatting. */
  get key() { return (this._key ??= postingKey(this.plain)); }
  get shingles() { return (this._sh ??= plainShingles(this.plain)); }
  get refs() { return (this._refs ??= extractRefs(this.plain)); }
  /** Normalised tokens with a digit: a reference number written without a label. */
  get tokens() { this.scan(); return this._tokens; }
  /** Every value a reference number of this text could have: normalised tokens with a digit,
   *  and what crek-refs reads from tokens with a URL or a "kind:" in them. A superset of
   *  refs ∪ tokens — the cheap lookup that decides which rows get the exact extractRefs(). */
  get candidates() { this.scan(); return this._candidates; }
  scan() {
    if (this._tokens) return;
    this._tokens = new Set();
    this._candidates = new Set();
    for (const tok of this.plain.match(REF_TOKEN_RE) ?? []) {
      const v = normRef(tok);
      if (v.length >= 3) this._candidates.add(v);
      if (v.length >= 5 && /\d/.test(v)) this._tokens.add(v);
      if (/[:/=]/.test(tok)) for (const r of extractRefs(tok)) this._candidates.add(r.value);
    }
  }
}
// A token (split as jobTokens splits) with a digit, a "/" (a URL) or a "kind:value" in it; the
// lookbehind starts every attempt at a token boundary, which keeps the scan linear.
const REF_TOKEN_RE = /(?<![^\s,;()[\]"'<>])[^\s,;()[\]"'<>]*?(?:\d|\/|[a-z]:[a-z0-9])[^\s,;()[\]"'<>]*/gi;

const jobTextCache = new WeakMap();
/** The row's posting_text analysis, or null when it has none. */
function jobText(job) {
  if (!jobTextCache.has(job)) {
    const raw = job.posting_text;
    jobTextCache.set(job, typeof raw === 'string' && raw.trim() ? new TextInfo(raw) : null);
  }
  return jobTextCache.get(job);
}

/**
 * crek-posting-format shingles() on a text that is already plain, without running toPlain again
 * (toPlain is idempotent, so the words — and the 32-bit FNV-1a hashes of k words joined by one
 * space — are the same; tests/match.test.mjs checks it). Sorted unique Uint32Array: a Set per row
 * of a full archive would cost hundreds of MB.
 */
function plainShingles(plain, k = BODY.k) {
  const w = fold(plain).split(/[^\p{L}\p{N}+#]+/u).filter(Boolean);
  const hash = (from, to) => {
    let h = 0x811c9dc5;
    for (let j = from; j < to; j++) {
      if (j > from) { h ^= 32; h = Math.imul(h, 0x01000193) >>> 0; }
      const word = w[j];
      for (let i = 0; i < word.length; i++) { h ^= word.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    }
    return h;
  };
  if (w.length < k) return w.length ? Uint32Array.of(hash(0, w.length)) : new Uint32Array(0);
  const out = new Uint32Array(w.length - k + 1);
  for (let i = 0; i + k <= w.length; i++) out[i] = hash(i, i + k);
  out.sort();
  let n = 0;
  for (let i = 0; i < out.length; i++) if (i === 0 || out[i] !== out[i - 1]) out[n++] = out[i];
  return out.slice(0, n);
}
export { plainShingles as _plainShingles }; // for the equivalence test only

/** The candidate's posting text: text_file, then text, then (only an id given) that row's posting_text. */
function candidateText(candidate, byId) {
  if (candidate.text_file && candidate._file === undefined) candidate._file = readTextFile(resolve(String(candidate.text_file)));
  if (candidate._file?.text) return { source: 'text_file', info: new TextInfo(candidate._file.text) };
  if (typeof candidate.text === 'string' && candidate.text.trim()) return { source: 'text', info: new TextInfo(candidate.text) };
  const own = candidate.id != null ? byId.get(String(candidate.id)) : null;
  const info = own ? jobText(own) : null;
  return info ? { source: 'row', info } : null;
}

/** Archive-level text facts, built once per archive (jobs array) and only when needed. */
const archiveCache = new WeakMap();
function archiveOf(jobs) {
  if (!archiveCache.has(jobs)) {
    const textRows = jobs.filter((j) => jobText(j));
    archiveCache.set(jobs, { textRows, bodyRows: textRows.filter((j) => jobText(j).body), template: null, refRows: null });
  }
  return archiveCache.get(jobs);
}

/**
 * Shingles common to the texts of many DIFFERENT postings (boilerplate), and each row's size without
 * them. Rows with the same text are counted once: the same posting saved in four rows (reposted,
 * a row per URL, from two agencies, a skipped row) is one posting, and its own text must not turn
 * into "boilerplate" and vanish from the comparison.
 */
function templateShingles(archive) {
  if (archive.template) return archive.template;
  const rows = archive.bodyRows;
  const groups = new Map();
  for (const j of rows) {
    // One group per text (its plain words): copies of one posting under any titles or agencies
    // count once; one agency's footer under many postings with their own requirements still
    // counts once per posting.
    const k = jobText(j).key || `#${j.id}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(jobText(j).shingles);
  }
  const lists = [...groups.values()].map((arrs) => {
    if (arrs.length === 1) return arrs[0];
    const u = new Uint32Array(arrs.reduce((n, a) => n + a.length, 0));
    let o = 0;
    for (const a of arrs) { u.set(a, o); o += a.length; }
    u.sort();
    let w = 0;
    for (let i = 0; i < u.length; i++) if (i === 0 || u[i] !== u[i - 1]) u[w++] = u[i];
    return u.subarray(0, w);
  });
  const limit = Math.max(BODY.templateMinRows, Math.ceil(BODY.templateShare * lists.length));
  let total = 0;
  for (const l of lists) total += l.length;
  const all = new Uint32Array(total);
  let at = 0;
  for (const l of lists) { all.set(l, at); at += l.length; }
  all.sort();
  const template = new Set();
  for (let i = 0; i < all.length;) {
    let e = i + 1;
    while (e < all.length && all[e] === all[i]) e++;
    if (e - i > limit) template.add(all[i]);
    i = e;
  }
  const sizes = new Map(rows.map((j) => [j, nonTemplate(jobText(j).shingles, template)]));
  archive.template = { set: template, sizes, limit };
  return archive.template;
}

function nonTemplate(sh, template) {
  if (!template.size) return sh.length;
  let n = 0;
  for (let i = 0; i < sh.length; i++) if (!template.has(sh[i])) n++;
  return n;
}

/**
 * Body similarity of every candidate with a text against every row with one, in a single pass over
 * the archive's shingles (one Map lookup per row shingle, whatever the number of candidates).
 * Sets candidate._sim: Map(row → {sim, enough}).
 */
function bodySimilarities(candidates, archive) {
  const withText = candidates.filter((c) => c._text?.info.body);
  if (!withText.length || !archive.bodyRows.length) return;
  const { set: template, sizes } = templateShingles(archive);
  const owners = new Map(); // shingle → indexes of the candidates that have it
  const cSize = withText.map((c, ci) => {
    let n = 0;
    for (const x of c._text.info.shingles) {
      if (template.has(x)) continue;
      n++;
      const list = owners.get(x);
      if (list) list.push(ci); else owners.set(x, [ci]);
    }
    return n;
  });
  const shared = withText.map(() => new Uint32Array(archive.bodyRows.length));
  archive.bodyRows.forEach((job, ri) => {
    const sh = jobText(job).shingles;
    for (let i = 0; i < sh.length; i++) {
      const list = owners.get(sh[i]);
      if (list) for (const ci of list) shared[ci][ri]++;
    }
  });
  withText.forEach((c, ci) => {
    c._sim = new Map();
    archive.bodyRows.forEach((job, ri) => {
      const min = Math.min(cSize[ci], sizes.get(job));
      c._sim.set(job, { sim: min ? shared[ci][ri] / min : 0, enough: min >= BODY.minShingles });
    });
  });
}

/**
 * The rows whose posting_text carries a number (exactly: crek-refs extractRefs, or the bare token),
 * and their distinct normalised titles — per value, on first use. Only rows whose cheap token set
 * has the value are read with extractRefs.
 */
function refRows(archive, value) {
  archive.refRows ??= new Map();
  let entry = archive.refRows.get(value);
  if (!entry) {
    const rows = new Set();
    const titles = new Set();
    for (const job of archive.textRows) {
      const info = jobText(job);
      if (!info.candidates.has(value)) continue;
      if (!info.tokens.has(value) && !info.refs.some((r) => r.value === value)) continue;
      rows.add(job);
      titles.add(titleForms(job.title).full || `#${job.id}`);
    }
    archive.refRows.set(value, (entry = { rows, titles: titles.size }));
  }
  return entry;
}

/** Same rate as the row stores: both missing counts as unchanged; one missing as changed. */
function rateUnchanged(salary, job) {
  const has = (r) => r && (r.min ?? r.max) != null;
  const a = has(salary) ? salary : null;
  const b = jobSalary(job);
  if (!a && !b) return true;
  if (!a || !b) return false;
  const pair = (r) => [Number(r.min ?? r.max), Number(r.max ?? r.min)];
  const unit = String(a.unit ?? 'hour').toLowerCase();
  const near = (x, y, tol) => Math.abs(x - y) <= tol;
  const cols = unit === 'month' ? [job.salary_min_month, job.salary_max_month]
    : unit === 'hour' ? [job.salary_min_hour, job.salary_max_hour] : null;
  if (cols && (cols[0] ?? cols[1]) != null) {
    const [x1, x2] = pair(a);
    const [y1, y2] = pair({ min: cols[0], max: cols[1] });
    return near(x1, y1, 0.5) && near(x2, y2, 0.5);
  }
  const ha = hourly(a);
  const hb = hourly(b);
  return near(ha.min, hb.min, 0.01 * Math.max(ha.min, hb.min) + 0.5) && near(ha.max, hb.max, 0.01 * Math.max(ha.max, hb.max) + 0.5);
}

// ---------------------------------------------------------------- reference numbers

/** Every ref a candidate carries: given explicitly, in its URLs, in its text (and text_file). */
function candidateRefs(candidate) {
  const out = [];
  const seen = new Set();
  explicitRefs(candidate.ref, out, seen);
  explicitRefs(candidate.refs, out, seen);
  for (const u of [...candidateUrls(candidate), ...(candidate.apply_urls ?? [])]) urlRefs(u, out, seen);
  if (typeof candidate.text === 'string' && candidate._text?.source !== 'text') extractRefs(toPlain(candidate.text), out, seen);
  if (candidate._text) extractRefs(candidate._text.info.plain, out, seen);
  return out;
}

const JOB_TEXT_FIELDS = ['title', 'source_url', 'apply_url', 'description', 'notes', 'communication'];
const jobRefCache = new WeakMap();
const jobTokenCache = new WeakMap();

function jobRefs(job) {
  if (!jobRefCache.has(job)) {
    jobRefCache.set(job, extractRefs(JOB_TEXT_FIELDS.map((f) => job[f]).filter(Boolean).join('\n')));
  }
  return jobRefCache.get(job);
}

/** Normalised whitespace-separated tokens of the row's text: a ref written without a label. */
function jobTokens(job) {
  if (!jobTokenCache.has(job)) {
    const text = JOB_TEXT_FIELDS.map((f) => job[f]).filter(Boolean).join(' ');
    jobTokenCache.set(job, new Set(text.split(/[\s,;()[\]"'<>]+/).map(normRef).filter((x) => x.length >= 5)));
  }
  return jobTokenCache.get(job);
}

/** true / false when both sides have a text long enough to stand for the posting, else null.
 *  The same plain words give the same shingles, so a known similarity under 1 settles it without
 *  hashing the texts. */
/**
 * The verdict of crek-posting-format compareTexts on the two texts — the same measure as the copy
 * script's (`store`): symmetric, so a section added or cut is a change, never "the same"; boilerplate
 * is not left out here (it is part of what changed or not). Null when a side has no text. Cached.
 */
function textVerdict(candidate, job) {
  const a = candidate._text?.info;
  const b = jobText(job);
  if (!a?.body || !b?.body) return null;
  candidate._tv ??= new Map();
  if (!candidate._tv.has(job)) candidate._tv.set(job, a.key === b.key ? { similarity: 1, containment: 1, verdict: 'same' } : compareTexts(a.plain, b.plain));
  return candidate._tv.get(job);
}

function sameText(candidate, job) {
  const v = textVerdict(candidate, job);
  return v ? v.verdict === 'same' : null;
}

/** The two texts' plain words are identical (not only above the threshold). */
function sameKey(candidate, job) {
  const a = candidate._text?.info;
  const b = jobText(job);
  return Boolean(a?.body && b?.body && a.key === b.key);
}

const POSTING_KEY = 'posting_text';
const alsoCache = new WeakMap();
/** Other addresses of the same posting recorded on the row: "ALSO: <url>" lines of notes (the
 *  comparing agent's "yes" on a likely repeat — the next scan meets that URL as a hard hit). */
export function alsoUrls(job) {
  if (!alsoCache.has(job)) {
    const out = [];
    // Anywhere in a line, any case, whatever date format before it; a full stop or a bracket after
    // the address is not part of it.
    // Upper case only: CREK writes "ALSO:"; an English "see also: <url>" in a note is no tie.
    for (const m of String(job.notes ?? '').matchAll(/\bALSO:\s*(https?:\/\/[^\s<>"'\])]+)/g)) out.push(m[1].replace(/[.,;:!?]+$/, ''));
    alsoCache.set(job, out);
  }
  return alsoCache.get(job);
}

function compare(candidate, job, ctx) {
  const { idfTitle, idfTech } = ctx;
  const reasons = [];
  let score = 0;
  let exact = false;
  const simHit = candidate._sim?.get(job) ?? null;
  const similarity = simHit ? simHit.sim : null;
  const pct = similarity == null ? '?' : Math.round(similarity * 100);
  let sameUrlOtherText = false;
  let sameUrlUnsure = false;
  let sameUrlEdited = false;

  // Hard identifiers first — when they hit, nothing else matters.
  // The same URL is a duplicate only when it names the posting: on a known ATS the posting id
  // decides (one eRecruiter form address serves every tenant), and a link shared by two different
  // companies is a suspicion, never proof.
  let urlSuspect = false;
  let urlReason = null;
  const candUrls = candidate._urls ?? candidateUrls(candidate);
  const jobUrls = [job.source_url, job.apply_url, ...alsoUrls(job)].filter(Boolean);
  const urlHits = candUrls.flatMap((a) => jobUrls.map((b) => ({ a, b, how: sameUrlPosting(a, b) })))
    .filter((x) => x.how);
  // An address the comparing agent tied to this row ("ALSO:" in notes): the same posting, whoever
  // posts it — another agency for the same client included.
  const also = alsoUrls(job);
  const alsoHit = also.length && candUrls.some((a) => also.some((b) => sameUrlPosting(a, b) === 'same'));
  const sameUrl = urlHits.find((x) => x.how === 'same');
  // Texts under a known address are compared only for a row without a decision (new / skipped);
  // for any other status the same URL is a duplicate, as before the copies existed.
  const undecided = REUSE_STATUSES.has(String(job.status ?? '').trim().toLowerCase());
  const tv = sameUrl && undecided ? textVerdict(candidate, job) : null;
  const textSame = tv ? tv.verdict === 'same' : null;
  const textDiffers = tv ? tv.verdict !== 'same' : false;
  const tpct = tv ? Math.round(tv.similarity * 100) : pct;
  let viaAlso = false;
  let sameUrlExtended = false;
  if (alsoHit) {
    // Another intermediary's text by design: the texts are not compared (only the rate is).
    score += 100; exact = true; viaAlso = true; reasons.push(t('match.same_url_also'));
  } else if (sameUrl && otherCompany(candidate, job) && textSame === true && sameClient(candidate, job)) {
    // Two intermediaries, one client, the same text at the same address: the same posting.
    score += 100; exact = true; sameUrlEdited = true;
    reasons.push(t('match.same_url_same_client', { pct: tpct }));
  } else if (sameUrl && otherCompany(candidate, job)) {
    urlSuspect = true; score += 3;
    urlReason = t('match.same_url_other_company', { ours: companyLabel(candidate.agency, candidate.company),
      theirs: companyLabel(job.agency, job.hiring_company) });
    reasons.push(urlReason);
  } else if (sameUrl && textSame === true && !sameKey(candidate, job)) {
    // The same posting after an edit: a hard hit (the first copy stays in the row).
    score += 100; exact = true; sameUrlEdited = true;
    reasons.push(t('match.same_url_edited', { pct: tpct }));
  } else if (sameUrl && textDiffers && tv.containment >= BODY.samePosting
    && (candidate._text?.info?.plain.length ?? 0) > (jobText(job)?.plain.length ?? 0)) {
    // The old text all still there, with more added (a new section of requirements): the same
    // posting, changed — read and scored again at once (no comparing agent), and the row's copy
    // is replaced by the new one after the new score.
    score += 100; exact = true; sameUrlExtended = true;
    reasons.push(t('match.same_url_extended', { pct: Math.round(tv.similarity * 100) }));
  } else if (sameUrl && textDiffers && tv.verdict === 'unsure') {
    // Close, or one text inside the other (a section added or cut): the user decides.
    sameUrlUnsure = true; urlSuspect = true; score += 5;
    urlReason = t('match.same_url_unsure', { pct: tpct });
    reasons.push(urlReason);
  } else if (sameUrl && textDiffers) {
    // Another text under an old address: a separate posting.
    sameUrlOtherText = true; score += 5;
    reasons.push(t('match.same_url_other_text', { pct: tpct }));
  } else if (sameUrl) {
    score += 100; exact = true; reasons.push(t('match.same_url'));
  } else if (urlHits.length) {
    urlSuspect = true; score += 3;
    urlReason = t('match.same_url_no_id', { ats: atsOf(urlHits[0].a) ?? atsOf(urlHits[0].b) ?? 'ATS' });
    reasons.push(urlReason);
  }
  // Reference numbers and ATS form ids, on both sides. A weak (short numeric) one needs the same
  // company as well; without it, it is only named.
  const cRefs = candidate._refs ?? [];
  const jRefs = cRefs.length ? jobRefs(job) : [];
  const inFields = cRefs.filter((c) => jRefs.some((j) => sameRef(c, j))
    || (c.kind === 'ref' && !isWeakRef(c) && jobTokens(job).has(c.value)));
  // The row's posting_text: the same evidence, unless the number is a template (footer) number.
  const info = cRefs.length > inFields.length ? jobText(job) : null;
  const inText = info ? cRefs.filter((c) => !inFields.includes(c) && refRows(ctx.archive, c.value).rows.has(job)
    && (info.refs.some((j) => sameRef(c, j)) || (c.kind === 'ref' && !isWeakRef(c) && info.tokens.has(c.value)))) : [];
  const templateRefs = [];
  for (const ref of inText) {
    const { titles } = refRows(ctx.archive, ref.value);
    if (titles > TEMPLATE_REF_TITLES) templateRefs.push({ ref, titles });
  }
  const sharedRefs = [...inFields, ...inText];
  const company = sharedRefs.length ? sameCompany(candidate, job) : false;
  for (const ref of sharedRefs) {
    const key = ref.kind === 'ref' ? 'match.ref' : POSTING_ID_KINDS.has(ref.kind) ? 'match.posting_id' : 'match.same_form';
    const tmpl = templateRefs.find((x) => x.ref === ref);
    if (tmpl) {
      score += 2;
      reasons.push(t('match.ref_template', { ref: fmtRef(ref), rows: tmpl.titles }));
    } else if (!isWeakRef(ref) || company) {
      if (!exact) score += 100;
      exact = true;
      reasons.push(t(key, { ref: fmtRef(ref) }));
    } else {
      score += 2;
      reasons.push(t('match.ref_weak', { ref: fmtRef(ref) }));
    }
  }

  // Title tokens, weighted by how rare they are in the archive.
  const candTitle = tokenize(candidate.title);
  const jobTitle = tokenize(job.title);
  const sharedTitle = candTitle.filter((t) => jobTitle.includes(t));
  for (const t of sharedTitle) score += 3 * idfTitle(t);

  // Technology tags: boards keep these in a closed vocabulary, so they travel between postings.
  const candTech = techList(candidate.tech ?? candidate.technologies);
  const jobTech = techList(job.technologies);
  const sharedTech = candTech.filter((t) => jobTech.includes(t));
  for (const t of sharedTech) score += 2 * idfTech(t);

  // Rate and location come from the client, not from the agency that reposted the role.
  if (salaryOverlap(candidate.salary, jobSalary(job))) { score += 1.5; reasons.push(t('match.salary_overlap')); }
  const candLoc = tokenize(candidate.location);
  const jobLoc = tokenize(job.location);
  if (candLoc.length && candLoc.some((t) => jobLoc.includes(t))) { score += 1; reasons.push(t('match.same_location')); }

  // Same company under two names is common enough to be worth its own signal.
  const candCompanies = tokenize(`${candidate.company ?? ''} ${candidate.agency ?? ''}`);
  const jobCompanies = tokenize(`${job.hiring_company ?? ''} ${job.agency ?? ''}`);
  const sharedCompany = candCompanies.filter((t) => jobCompanies.includes(t));
  if (sharedCompany.length) { score += 2; reasons.push(t('match.company', { names: sharedCompany.join(', ') })); }

  const likely = exact ? null : likelySamePosting(candidate, job);
  if (likely) {
    reasons.unshift(t(likely === 'overlap' ? 'match.likely_same_posting' : 'match.likely_same_posting_no_rate'));
  }

  // Body similarity: most likely the same posting — never a duplicate on its own.
  const sameBody = Boolean(simHit?.enough && similarity >= BODY.sameBody);
  if (sameBody) {
    score += 20 * similarity;
    if (!sameUrlOtherText && !sameUrlUnsure && !sameUrlEdited) {
      if (exact) reasons.push(t('match.same_body', { pct }));
      else reasons.unshift(t('match.same_body', { pct }));
    }
  }

  const status = String(job.status ?? '').trim().toLowerCase();

  // nofluffjobs: another city page of what looks like the same posting (no reference to prove it).
  let otherPlace = null;
  if (!exact) {
    const slugs = companySlugs(candidate, job);
    for (const a of candUrls) {
      for (const b of jobUrls) otherPlace ??= nfjPlaceVariant(a, b, slugs);
    }
    if (otherPlace) { score += 3; reasons.unshift(t('match.nfj_other_place', otherPlace)); }
  }

  // A skipped entry was set aside without review: whatever matched, it carries no decision.
  const skipped = status === 'skipped';
  if (skipped) reasons.unshift(t('match.previously_skipped'));
  // A closed entry was stopped by the employer: the same posting active again has reopened.
  const closed = status === 'closed';
  if (closed) reasons.unshift(t('match.previously_closed'));
  // A duplicate row points at the entry that holds the decision.
  if (job.duplicate_of_id) reasons.push(t('match.duplicate_of', { id: job.duplicate_of_id }));

  return { score, exact, likely, otherPlace, urlSuspect: exact ? false : urlSuspect,
    urlReason: exact ? null : urlReason, skipped, closed, sharedTitle, sharedTech, sharedRefs, reasons,
    similarity, sameBody, sameUrlOtherText, sameUrlUnsure, sameUrlEdited, sameUrlExtended, viaAlso, status, templateRefs: templateRefs.map((x) => x.ref) };
}

/**
 * For the entries listed only (hashing every row's text would cost a full pass):
 * same_text, unchanged (same text and the same rate) and reuse_score — a hard hit on an entry
 * already scored (new / skipped), unchanged, keeps its match_score: no deep read needed.
 */
function annotate(candidate, job, cmp) {
  if ('textSame' in cmp) return cmp;
  // Through an ALSO: address the text is another intermediary's by design: only the rate decides.
  cmp.textSame = cmp.viaAlso ? null : sameText(candidate, job);
  cmp.unchanged = cmp.viaAlso ? rateUnchanged(candidate.salary, job)
    : cmp.textSame === null ? null : cmp.textSame && rateUnchanged(candidate.salary, job);
  const reusable = cmp.exact && REUSE_STATUSES.has(cmp.status);
  const score = job.match_score;
  cmp.reuseScore = reusable && cmp.unchanged === true && score != null && score !== '' && Number.isFinite(Number(score))
    ? Number(score) : null;
  if (cmp.reuseScore != null) cmp.reasons.push(t('match.unchanged_reuse_score', { id: job.id, score: cmp.reuseScore }));
  else if (reusable && cmp.unchanged === false) {
    cmp.reasons.push(t(cmp.textSame ? 'match.changed_rate' : 'match.changed_text', { id: job.id }));
  } else if (reusable && !cmp.viaAlso && !jobText(job) && POSTING_KEY in job) {
    // A row from before its copy existed: read it once more, and store the copy into the row.
    // (Only when the copies were read at all: a run without texts cannot tell — null.)
    cmp.rowWithoutCopy = true;
    cmp.reasons.push(t('match.row_without_copy', { id: job.id }));
  }
  if (!(POSTING_KEY in job)) cmp.rowWithoutCopy = null;
  return cmp;
}

// ---------------------------------------------------------------- reporting

function fmtDate(job) {
  const raw = job.found_at ?? job.updated_at ?? '';
  return String(raw).slice(0, 10) || '?';
}

function fmtLine(job, cmp) {
  const who = [job.agency, job.hiring_company].filter(Boolean).join(' / ') || '-';
  const shared = [...cmp.sharedTitle, ...cmp.sharedTech];
  const why = [
    ...cmp.reasons,
    shared.length ? t('match.shared', { tokens: shared.join(', ') }) : null,
  ].filter(Boolean).join('; ');
  return `#${job.id} | ${job.title ?? '-'} | ${who} | ${job.status ?? '-'} | ${fmtDate(job)} | ${why}`;
}

/** A `!` kind of hit: likely the same posting, another NFJ city page, a URL that proves nothing,
 *  the same text, or the same URL with another text. */
const soft = (cmp) => Boolean(cmp.likely || cmp.otherPlace || cmp.urlSuspect || cmp.sameBody || cmp.sameUrlOtherText || cmp.textSame === true);

/** `!!` duplicate, `!` a soft hit; `~~` / `~` the same against a skipped entry. */
function marker(cmp) {
  if (cmp.exact) return cmp.skipped ? '~~ ' : '!! ';
  if (soft(cmp)) return cmp.skipped ? '~  ' : '!  ';
  return '   ';
}

// ---------------------------------------------------------------- matching

/**
 * For each candidate, the closest archive rows: [{candidate, scored: [{job, cmp}]}] in input order,
 * plus rootOf() to follow duplicate_of_id. `jobs` are pipeline rows as crek-db returns them.
 */
export function matchCandidates(candidates, jobs, { top = DEFAULT_TOP } = {}) {
  const byId = new Map(jobs.map((j) => [String(j.id), j]));
  for (const c of candidates) {
    c._sim = null;
    c._text = candidateText(c, byId);
    c._urls = candidateUrls(c);
    c._refs = candidateRefs(c);
  }
  const archive = archiveOf(jobs);
  bodySimilarities(candidates, archive);
  const rootOf = (job) => {
    let cur = job;
    for (let i = 0; i < 10 && cur?.duplicate_of_id && byId.has(String(cur.duplicate_of_id)); i++) cur = byId.get(String(cur.duplicate_of_id));
    return cur ?? job;
  };
  const idfTitle = buildIdf(jobs.map((j) => tokenize(j.title)));
  const idfTech = buildIdf(jobs.map((j) => techList(j.technologies)));
  const ctx = { idfTitle, idfTech, archive };
  const results = candidates.map((candidate) => {
    const scored = jobs
      .filter((job) => candidate.id == null || String(job.id) !== String(candidate.id))
      .map((job) => ({ job, cmp: compare(candidate, job, ctx) }))
      .filter(({ cmp }) => cmp.score > 0.5 || soft(cmp));
    const tier = ({ cmp }) => (cmp.exact ? 2 : soft(cmp) ? 1 : 0);
    scored.sort((a, b) => tier(b) - tier(a) || b.cmp.score - a.cmp.score);
    const hits = scored.filter((x) => tier(x) > 0).length;
    const listed = scored.slice(0, Math.max(top, hits));
    for (const { job, cmp } of listed) annotate(candidate, job, cmp);
    return { candidate, scored: listed };
  });
  return { results, rootOf };
}

/** The --json shape: one object per candidate. */
export function resultsJson({ results, rootOf }) {
  return results.map(({ candidate, scored }) => ({
    candidate: candidate.title,
    candidate_id: candidate.id ?? null,
    candidate_refs: candidate._refs.map(fmtRef),
    candidate_text: candidate._text
      ? { source: candidate._text.source, chars: candidate._text.info.plain.length, compared: candidate._text.info.body }
      : null,
    matches: scored.map(({ job, cmp }) => ({
      id: job.id, title: job.title, agency: job.agency, hiring_company: job.hiring_company,
      status: job.status, date: fmtDate(job), applied_date: job.applied_date ?? null,
      duplicate_of_id: job.duplicate_of_id ?? null, root_id: rootOf(job).id, root_status: rootOf(job).status,
      shared_refs: cmp.sharedRefs.map(fmtRef), score: Number(cmp.score.toFixed(2)),
      exact: cmp.exact, likely_same_posting: Boolean(cmp.likely), url_suspect: cmp.urlSuspect, url_reason: cmp.urlReason,
      other_place: cmp.otherPlace ? `${cmp.otherPlace.a} / ${cmp.otherPlace.b}` : null,
      previously_skipped: cmp.skipped,
      previously_closed: cmp.closed,
      likely_same_posting_rate: cmp.likely ?? null, shared: [...cmp.sharedTitle, ...cmp.sharedTech], reasons: cmp.reasons,
      body_similarity: cmp.similarity == null ? null : Number(cmp.similarity.toFixed(3)),
      same_body: cmp.sameBody, same_url_other_text: cmp.sameUrlOtherText,
      same_url_unsure: cmp.sameUrlUnsure, same_url_edited: cmp.sameUrlEdited,
      same_text: cmp.textSame, unchanged: cmp.unchanged, reuse_score: cmp.reuseScore,
      row_without_copy: cmp.rowWithoutCopy === undefined ? false : cmp.rowWithoutCopy, same_url_extended: Boolean(cmp.sameUrlExtended),
      replace_copy: Boolean(cmp.sameUrlExtended), via_also: Boolean(cmp.viaAlso),
      template_refs: cmp.templateRefs.map(fmtRef),
    })),
  }));
}

export { sameTitle, likelySamePosting, titleForms, companyName, sameCompany, otherCompany, tokenize, hourly, rateUnchanged };

// ---------------------------------------------------------------- main

async function main(args) {
  const opt = { top: DEFAULT_TOP };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--config') opt.config = args[++i];
    else if (a === '--api') opt.api = args[++i];
    else if (a === '--lang') opt.lang = args[++i];
    else if (a === '--auth') opt.auth = args[++i];
    else if (a === '--candidates') opt.candidates = args[++i];
    else if (a === '--top') opt.top = Number(args[++i]);
    else if (a === '--json') opt.json = true;
    else if (a === '--refresh') { /* pre-1.9 option: there is no cache any more */ }
    else if (a === '--cache') { i++; /* pre-1.9 option: there is no cache any more */ }
    else if (a === '-h' || a === '--help') usage();
    else usage(`unknown option ${a}`);
  }
  if (!Number.isInteger(opt.top) || opt.top < 1) usage('--top takes a positive whole number');

  let where;
  try { where = resolveDb(opt); } catch (err) { usage(err.message); }
  // Language: --lang, then env CREK_LANG, then presentation.language from the config.
  setLanguage(opt.lang ?? (process.env.CREK_LANG || undefined) ?? where.language);

  let raw;
  try {
    raw = opt.candidates ? readFileSync(resolve(opt.candidates), 'utf8') : readFileSync(0, 'utf8');
  } catch (err) { usage(`cannot read the candidates: ${err.message}`); }
  let candidates;
  try {
    candidates = JSON.parse(raw);
  } catch (err) {
    usage(`candidates are not valid JSON: ${err.message}`);
  }
  if (!Array.isArray(candidates)) candidates = [candidates];
  if (!candidates.length) usage('no candidates given');
  if (candidates.some((c) => !c || typeof c !== 'object' || !c.title)) usage('every candidate needs a "title"');
  for (const c of candidates) {
    if (c.text_file == null) continue;
    try { c._file = readTextFile(resolve(String(c.text_file))); } catch (err) {
      usage(`"${c.title}": cannot read text_file: ${err.message}`);
    }
  }

  const pipe = await openDb(where.db, { baseDir: where.baseDir });
  let jobs;
  // posting_text comes only on request (it is large); a database without the column has none.
  // The copies are read only when they can matter: a candidate with a text (to compare) or with
  // reference numbers (found in the copies too). The title-level run of a scan reads none.
  const needTexts = candidates.some((c) => c.text || c.text_file || c.id != null || c.ref || (Array.isArray(c.refs) && c.refs.length)
    || c.apply_url || (Array.isArray(c.apply_urls) && c.apply_urls.length));
  try { jobs = await pipe.listJobs({ postingText: needTexts }); } finally { await pipe.close(); }
  const matched = matchCandidates(candidates, jobs, { top: opt.top });

  if (opt.json) {
    console.log(JSON.stringify(resultsJson(matched), null, 1));
    return;
  }
  const { results } = matched;
  console.log(t('match.header', { entries: jobs.length, candidates: candidates.length }));
  for (const { candidate, scored } of results) {
    console.log(`\n== ${candidate.title}${candidate.agency ? ` @ ${candidate.agency}` : ''}`
      + (candidate._refs.length ? `  [${candidate._refs.map(fmtRef).join('; ')}]` : '')
      + (candidate._text ? `  (${t(candidate._text.info.body ? 'match.text_compared' : 'match.text_too_short',
        { source: candidate._text.source, chars: candidate._text.info.plain.length })})` : ''));
    if (!scored.length) {
      console.log(`   ${t('match.nothing_similar')}`);
      continue;
    }
    for (const { job, cmp } of scored) {
      console.log(`   ${marker(cmp)}${fmtLine(job, cmp)}`);
    }
  }
  const all = results.flatMap(({ scored }) => scored.map(({ cmp }) => cmp));
  const hits = all.filter((cmp) => cmp.exact || soft(cmp));
  if (hits.some((cmp) => !cmp.skipped)) console.log(`\n${t('match.legend')}`);
  if (all.some((cmp) => cmp.sameBody || cmp.sameUrlOtherText || cmp.reuseScore != null)) console.log(`\n${t('match.legend_text')}`);
  if (hits.some((cmp) => cmp.skipped)) console.log(`\n${t('match.legend_skipped')}`);
  console.log(`\n${t('match.closing')}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`error: ${err instanceof DbError ? err.message : err.stack ?? err}`);
    process.exit(1);
  });
}
