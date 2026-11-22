#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
/**
 * crek-posting-text — copy a posting's own text from the page into jobs.posting_text, 1:1 in the
 * CREK posting text format (crek-posting-format.mjs), without the text passing through the model.
 *
 *   node crek-posting-text.mjs capture --tabs 812,813=1234 --config crek.config.json
 *   node crek-posting-text.mjs capture --urls rows.json --config crek.config.json   # backfill, "-" = stdin
 *   node crek-posting-text.mjs store --ids 1234,1235 --config crek.config.json
 *   node crek-posting-text.mjs prune --older-than 14d --config crek.config.json
 *
 * capture --tabs reads tabs that are already open, found by the [N] prefix of their title (as
 * crek-closed-check --tabs does), with one Runtime.evaluate each — read only: no navigation, no
 * click, no reload, no Input.* event, on LinkedIn as anywhere else. On LinkedIn the agent clicks
 * "See more" by hand first; a collapsed description is refused. The page code (pageExpression in
 * crek-posting-walker.mjs) picks the posting's container — the board's `posting` block in
 * boards.json (selector minus exclude; LinkedIn by its headings), then JSON-LD
 * JobPosting.description, then a heuristic (saved, marked method "heuristic") — and turns it into
 * CREK posting text: paragraphs, **bold**, *italic*, lists, "## " headings, table rows with " | ",
 * no HTML, no buttons, no menus, no similar offers.
 *
 * Quality gates before anything is kept, each refusal with its reason: a page redirected away from
 * the posting — the board's home page, a list, a search, the company's page, an error page
 * (redirectOf of crek-landing.mjs against the URL opened and the row's source_url / apply_url;
 * code "redirected", the final URL in final_url; never kept, not even with --keep-closed), a closed
 * posting (judge() of crek-closed-rules.mjs), a login wall, a CAPTCHA or bot check, a copy under
 * 300 characters, none of the title's words in the copy, a collapsed LinkedIn description, no
 * container at all, a copy that reads as a home page or list (two of its phrases, no JobPosting
 * data: code "landing").
 *
 *   N=id  writes the copy straight into row id. Without =id the copy goes into the intermediate
 *         file <dir>/<sha1 of the canonical URL>.json (mode 0600) and `store --ids` puts it into
 *         the row later (the deep read of a scan runs before the row exists).
 *
 * A row that already has posting_text is never overwritten. The two texts are compared with the
 * thresholds of crek-posting-format (compareTexts — the same as crek-match's, never exact
 * equality, since a page changes a counter or a date): 95% or more in common in both directions —
 * `same`, nothing happens (the first copy stays); one text mostly inside the other (a section added
 * or cut, a fragment), or 80–95% — `unsure`, the user decides, the copy kept in its file; less —
 * `different`, a SEPARATE posting, the copy kept in its file, so that the session records a
 * new row for it and runs `store --ids <new id>`. Only --force overwrites, and only on the user's
 * explicit word.
 *
 * capture --urls (backfill: a JSON list of {"id", "url"} or CREK rows with source_url) opens ONE
 * tab of its own in the background — in CREK's work window, or with --scan in that scan's window —
 * navigates it through the list with a pause between pages (--delay, default 3000 ms plus a random
 * jitter of up to half of it) and closes it at the end. LinkedIn URLs are never opened by this
 * script: they come back `skipped` — open them by hand at human pace, then capture --tabs N=id.
 * Rows that already have posting_text are skipped (unless --force). Only chrome-shared ports
 * (env CS_CHROME_PORT, 9226, 9227) — never 9222, which can be the user's everyday browser.
 *
 * audit (read only) looks through the rows' copies for the ones that are not a posting: a text
 * that reads as a board's home page or list (landingText of crek-landing.mjs — code "landing"),
 * and groups of 3+ rows of one site whose copies are the same text (95%+) under different URLs
 * ("shared": a home page copied for several expired postings — or one text for several roles;
 * the user looks). It prints ids, sites, phrases, never the texts.
 *
 * clear --ids N,... --confirmed removes the copy of these rows (posting_text → NULL), after a backup
 * of the copies into <config dir>/tmp/crek-backups/posting-text.<YYYYMMDD-HHMMSS>.json (0600, the
 * newest 10 kept); only on the user's word — a copy is otherwise never removed.
 *
 * store --ids assigns the files to rows by canonicalUrl (crek-refs.mjs) over the row's source_url /
 * apply_url and the file's url / urls, writes posting_text (same rules as above) and deletes the
 * files it stored (or found `same`); a file older than STALE_HOURS (48 h) is not stored (`stale`):
 * it is from an earlier scan, and a row of the same URL now may be another posting. prune deletes
 * files older than --older-than (default 14d; a scan ends with --older-than 6h for its own leftovers).
 *
 * Default --dir: <directory of crek.config.json>/tmp/crek-postings/ (mode 0700).
 * Output: one line per tab / row, or --json. Statuses: stored, same, unsure, different, file, refused,
 * skipped, stale, missing (no file for the row), error. Exit 0 — done (refusals are reported, not fatal);
 * 1 — no browser, no database, or a database write failed; 2 — usage. Requires Node >= 22.
 */
import {
  readFileSync, writeFileSync, renameSync, readdirSync, statSync, unlinkSync, mkdirSync, chmodSync, existsSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { postingTextValue, postingKey, plainWords, shingles, toPlain, overlap, SAME_POSTING } from './crek-posting-format.mjs';
import { compareTexts } from './crek-posting-format.mjs';
import { pageExpression } from './crek-posting-walker.mjs';
import { judge } from './crek-closed-rules.mjs';
import { redirectOf, landingText, landingPhrases } from './crek-landing.mjs';
import { pruneBackups } from './crek-migrations.mjs';
import { canonicalUrl } from './crek-refs.mjs';
import { connect, listPages, closeTab, goto, sleep, isLinkedin, navigableUrl } from './crek-cdp.mjs';
import { CHROME_SHARED_PORTS, findChromeSharedPort, openWorkTab, openInScan, cdpDriver, tabNumber, validScanName } from './crek-window.mjs';

export const MIN_CHARS = 300;
export const DEFAULT_DELAY_MS = 3000;
export const DEFAULT_PRUNE = '14d';
export const STALE_HOURS = 48;
export const FILE_FORMAT = 'crek-posting-text/1';
const BOARDS_FILE = fileURLToPath(new URL('./boards.json', import.meta.url));
export const LINKEDIN_SKIPPED = 'linkedin — open by hand at human pace, then capture --tabs N=id';

export class UsageError extends Error {}

// ---------------------------------------------------------------- pure helpers (tested)

/** "812,813=1234" → [{tab: 812, id: null}, {tab: 813, id: 1234}]. */
export function parseTabs(value) {
  const out = [];
  for (const part of String(value ?? '').split(/[\s,]+/).filter(Boolean)) {
    const m = /^(\d+)(?:=(\d+))?$/.exec(part);
    if (!m) throw new UsageError(`--tabs takes N or N=id, e.g. --tabs 812,813=1234 (got "${part}")`);
    out.push({ tab: Number(m[1]), id: m[2] ? Number(m[2]) : null });
  }
  if (!out.length) throw new UsageError('--tabs needs at least one tab number');
  return out;
}

/** "1,2 3" → [1, 2, 3]. */
export function parseIds(value) {
  const ids = String(value ?? '').split(/[\s,]+/).filter(Boolean);
  if (!ids.length || ids.some((x) => !/^\d+$/.test(x) || Number(x) < 1)) throw new UsageError('--ids takes row ids, e.g. --ids 1234,1235');
  return ids.map(Number);
}

/** "14d" / "36h" / "90m" / "7" (days) → milliseconds. */
export function parseAge(value) {
  const m = /^(\d+)\s*([dhm]?)$/i.exec(String(value ?? '').trim());
  if (!m) throw new UsageError('--older-than takes an age, e.g. 14d, 36h, 90m');
  const unit = { d: 86400000, h: 3600000, m: 60000, '': 86400000 }[m[2].toLowerCase()];
  return Number(m[1]) * unit;
}

/** The --urls input: [{id, url, title}] from {"id","url"} objects, CREK rows (source_url) or URL strings. */
export function parseUrlList(data) {
  const list = Array.isArray(data) ? data : data && Array.isArray(data.jobs) ? data.jobs : [data];
  return list.map((x) => (typeof x === 'string'
    ? { id: null, url: x, title: null }
    : { id: x?.id != null ? Number(x.id) : null, url: x?.url ?? x?.source_url ?? null, title: x?.title ?? null }))
    .filter((x) => x.url);
}

function siteOf(url) {
  try {
    const h = new URL(String(url)).hostname.toLowerCase().replace(/^www\./, '');
    const parts = h.split('.');
    return parts.length > 2 ? parts.slice(-2).join('.') : h;
  } catch { return null; }
}

/** The board with a `posting` block whose site the URL is on (pracuj.pl for it.pracuj.pl and www.pracuj.pl). */
export function boardFor(url, boards) {
  const site = siteOf(url);
  if (!site) return null;
  return (boards ?? []).find((b) => b.posting && siteOf(b.url) === site) ?? null;
}

/** The board's posting block, patched by the config's boards.override.<key>.posting. */
export function postingFor(board, config) {
  if (!board) return {};
  return { ...board.posting, ...(config?.boards?.override?.[board.key]?.posting ?? {}) };
}

const STOP = new Set(['senior', 'junior', 'mid', 'regular', 'lead', 'principal', 'staff', 'expert', 'specialist',
  'remote', 'hybrid', 'zdalnie', 'praca', 'job', 'the', 'and', 'for', 'with', 'oraz', 'dla', 'lub', 'w/m',
  'k/m/n', 'm/f/d', 'linkedin', 'pracuj', 'justjoin', 'careers', 'kariera']);

/** Words of a title that the copy should contain at least one of (folded, 3+ letters, no fillers). */
export function titleWords(title) {
  return [...new Set(plainWords(title))].filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w));
}

/** Is any of the title's words in the text? Polish endings allowed ("inżynier" ~ "inżyniera"). */
export function titleInText(title, text) {
  const want = titleWords(title);
  if (!want.length) return true;
  const have = new Set(plainWords(text));
  return want.some((w) => have.has(w) || (w.length >= 5 && [...have].some((h) => h.startsWith(w.slice(0, Math.max(5, w.length - 3))))));
}

/** The page's title without the [N] prefix and the " | Board" / " - Board" tail. */
export function cleanTitle(title) {
  return String(title ?? '').replace(/^\[\d+\]\s*/, '').split(/\s+[|–—]\s+|\s+-\s+(?=[^-]*$)/)[0].trim();
}

const LOGIN_URL = /linkedin\.com\/(authwall|login|checkpoint|uas\/login|signup)|\/(login|signin|sign-in|logowanie|zaloguj)([/?#]|$)/i;
const LOGIN_TEXT = /sign in to (see|view) (more|the full|this)|join (now )?to see|log in to see|zaloguj się, (aby|by) zobaczyć|zaloguj się, aby kontynuować/i;
const BOT_TITLE = /just a moment|attention required|verify you are human|are you a robot|security check|captcha|pardon our interruption|access denied/i;
const BOT_TEXT = /verify you are human|checking (if the site connection is secure|your browser)|enable javascript and cookies to continue|are you a robot|press (&|and) hold|performing security verification|potwierdź, że jesteś człowiekiem|nie jesteś robotem/i;

/**
 * Why the copy of a page must not be kept, or null: {code, reason}. `seen` is what pageExpression
 * returned, `text` the normalised copy, `title` the title the copy must mention.
 */
export function gate(seen, text, title, { keepClosed = false, wanted = [] } = {}) {
  // Redirected away from the posting (crek-landing.mjs): an expired posting often lands on the
  // board's home page or list, which says nothing about "closed" — never kept, not even with
  // --keep-closed; the final URL is the proof.
  const moved = seen.url ? redirectOf(wanted, seen.url, { canonical: canonicalUrl }) : null;
  if (moved && !moved.ok) return { code: 'redirected', reason: `closed: ${moved.reason}`, final_url: moved.url };
  const verdict = judge({ url: seen.url, status: seen.status, title: seen.title, text: seen.page_text ?? '' });
  // A closed page usually still shows the text; for a row of its own (backfill, --keep-closed) the
  // copy is kept — but never a 404 or a not-found page (the other checks below refuse those anyway).
  if (verdict.state === 'closed' && !(keepClosed && !(seen.status >= 400))) return { code: 'closed', reason: `closed: ${verdict.reason}` };
  const short = toPlain(text ?? '').length < 1500;
  if (LOGIN_URL.test(seen.url ?? '') || (LOGIN_TEXT.test(seen.page_text ?? '') && (short || isLinkedin(seen.url)))) {
    return { code: 'login', reason: 'a login wall, not the posting — sign in in the browser, then capture again' };
  }
  if (BOT_TITLE.test(seen.title ?? '') || (BOT_TEXT.test(seen.page_text ?? '') && short)) {
    return { code: 'captcha', reason: 'a CAPTCHA / bot check page — solve it in the browser (or another browser), then capture again' };
  }
  if (!seen.method) return { code: 'no_container', reason: 'no posting container on the page (no board selector, no JSON-LD, no heuristic match)' };
  if (seen.collapsed) return { code: 'collapsed', reason: "the description is collapsed — click 'See more' by hand, then capture again" };
  const n = toPlain(text ?? '').length;
  if (n < MIN_CHARS) return { code: 'short', reason: `too short (${n} characters, at least ${MIN_CHARS}) — not the posting, or not loaded yet` };
  if (title && !titleInText(title, text)) return { code: 'title', reason: `none of the title's words ("${title}") in the copy — the wrong part of the page` };
  const landing = seen.jsonld?.text || seen.jsonld?.title ? null : landingText(text);
  if (landing) {
    return { code: 'landing', reason: `the copy reads as the board's home page or list of offers ("${landing.phrases.join('", "')}"), not one posting — a closed posting redirects there`, final_url: seen.url ?? null };
  }
  return null;
}

/** Share of the JSON-LD description's shingles found in the copy (0..1). */
export function coverage(jsonldText, text) {
  const j = shingles(jsonldText);
  if (!j.size) return 1;
  const t = shingles(text);
  let n = 0;
  for (const x of j) if (t.has(x)) n++;
  return n / j.size;
}

function unique(list) { return [...new Set(list.filter(Boolean))]; }

/**
 * The copy of one page: {ok: true, record} or {ok: false, code, reason, seen}. `title` — the row's
 * title when known; else the JSON-LD title, the h1, the page title.
 */
export function buildRecord(seen, { title = null, url = null, tab = null, board = null, now = new Date(), keepClosed = false, wanted = [] } = {}) {
  const want = title || seen.jsonld?.title || seen.h1 || cleanTitle(seen.title) || null;
  let value;
  try { value = postingTextValue(seen.text ?? ''); } catch (err) { return { ok: false, code: 'html', reason: err.message, seen }; }
  const text = value.text ?? '';
  const refused = gate(seen, text, want, { keepClosed, wanted });
  if (refused) return { ok: false, ...refused, seen };
  const warnings = [...(seen.warnings ?? [])];
  const moved = seen.url ? redirectOf(wanted, seen.url, { canonical: canonicalUrl }) : null;
  if (moved?.ok) warnings.push(moved.warning);
  if ((seen.method === 'selector' || seen.method === 'linkedin') && seen.jsonld?.text) {
    const c = coverage(seen.jsonld.text, text);
    if (c < 0.6) warnings.push(`the copy holds only ${Math.round(c * 100)}% of the JSON-LD description — posting.selector of this board may be stale`);
  }
  if (seen.method === 'heuristic') warnings.push('container found by the heuristic — check the copy; add posting.selector for this board');
  const pageUrl = seen.url || url;
  return {
    ok: true,
    record: {
      format: FILE_FORMAT,
      url: pageUrl,
      canonical_url: canonicalUrl(pageUrl),
      urls: unique([url, seen.url, ...(seen.urls ?? [])]),
      title: want,
      board: board?.key ?? null,
      method: seen.method,
      selector: seen.selector ?? null,
      chars: text.length,
      truncated: value.truncated,
      key: postingKey(text),
      captured_at: now.toISOString(),
      tab,
      warnings,
      text,
    },
  };
}

/** The intermediate file of a URL: <dir>/<sha1 of its canonical URL>.json. */
export function filePath(dir, url) {
  return join(dir, `${createHash('sha1').update(canonicalUrl(url) ?? String(url)).digest('hex')}.json`);
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* not ours to change */ }
}

/** Write a record (atomically, mode 0600); returns its path. */
export function writeRecord(dir, record) {
  ensureDir(dir);
  const path = filePath(dir, record.url);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 1)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return path;
}

const RECORD_FILE = /^[0-9a-f]{40}\.json$/;

/** Every intermediate file of the directory: [{path, record}] (unreadable ones skipped). */
export function readRecords(dir) {
  let names;
  try { names = readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names.filter((x) => RECORD_FILE.test(x))) {
    const path = join(dir, n);
    try {
      const record = JSON.parse(readFileSync(path, 'utf8'));
      if (record?.format === FILE_FORMAT && typeof record.text === 'string') out.push({ path, record });
    } catch { /* half-written or foreign */ }
  }
  return out;
}

/** The files whose url / urls name the row's source_url or apply_url, newest first. */
export function recordsForRow(row, records) {
  const mine = new Set([row.source_url, row.apply_url].filter(Boolean).map(canonicalUrl).filter(Boolean));
  if (!mine.size) return [];
  return records
    .filter(({ record }) => unique([record.url, ...(record.urls ?? [])]).some((u) => mine.has(canonicalUrl(u))))
    .sort((a, b) => String(b.record.captured_at).localeCompare(String(a.record.captured_at)));
}

/**
 * Put a copy into a row, by the rules of the header: nothing over an existing text unless `force`.
 * Returns {status: stored|same|different, key, existing_key, replaced}.
 */
export async function applyText(pipe, row, text, { force = false } = {}) {
  const key = postingKey(text);
  const existing = row.posting_text ?? null;
  const existingKey = existing ? postingKey(existing) : null;
  if (existing && !force) {
    // The thresholds of crek-posting-format (the same as crek-match's): never exact equality.
    const { similarity, containment, verdict } = compareTexts(existing, text);
    return { status: verdict, similarity: Number(similarity.toFixed(3)), containment: Number(containment.toFixed(3)), key, existing_key: existingKey,
      longer: text.length > existing.length ? 'new' : 'stored' };
  }
  if (!await pipe.updateJob(row.id, { posting_text: text })) throw new Error(`no row #${row.id}`);
  return { status: 'stored', key, existing_key: existingKey, replaced: Boolean(existing) };
}

/** Delete intermediate files older than `ageMs` (and stray .tmp files). */
export function prune(dir, ageMs, now = Date.now()) {
  let names;
  try { names = readdirSync(dir); } catch { return { deleted: 0, kept: 0 }; }
  let deleted = 0;
  let kept = 0;
  for (const n of names) {
    // The intermediate files, their half-written temporaries, and the row copies a scan wrote
    // for the comparing agent (row-<id>.txt).
    if (!RECORD_FILE.test(n) && !/^[0-9a-f]{40}\.json\.\d+\.tmp$/.test(n) && !/^row-\d+\.txt$/.test(n)) continue;
    const path = join(dir, n);
    try {
      if (now - statSync(path).mtimeMs > ageMs) { unlinkSync(path); deleted++; } else kept++;
    } catch { /* gone meanwhile */ }
  }
  return { deleted, kept };
}

// ---------------------------------------------------------------- the runs (driver-based, tested)
//
// `d` is the browser: pages() → [{id, title, url, webSocketDebuggerUrl}], attach(page) → {evaluate,
// send, close}, and for --urls openTab() → {id, page}, goto(page, url), closeTab(id), sleep(ms).
// `ctx`: {boards, config, dir, pipe, force, now, random, delay}.

function failure(err) { return err?.message ?? String(err); }

/** What to do when a row already holds another text (the file stays for it). */
function verdictReason(id, res) {
  const pct = Math.round((res.similarity ?? 0) * 100);
  if (res.status === 'unsure') {
    const inside = Math.round((res.containment ?? 0) * 100);
    const hint = inside >= 95
      ? (res.longer === 'new' ? ' — the stored copy is all inside the new one: a section was added (or the first copy was a fragment)' : ' — the new copy is all inside the stored one: a section was cut (or this copy is a fragment)')
      : '';
    return `row #${id} holds a text ${pct}% the same${hint}: the same posting edited, or a new one? — the user decides; the same posting with a fuller text: store --ids ${id} --force; the same, nothing new: nothing to do (prune drops the file); a new one: record a new row, then store --ids <new id>`;
  }
  return `row #${id} holds another posting text (${pct}% the same): a separate posting — record a new row for it, then store --ids <new id> (--force overwrites, only on the user's explicit word)`;
}

/** The URLs a posting was opened at: the requested one (--urls) and the row's source_url / apply_url. */
function wantedOf(row, requested = null) {
  return unique([requested, row?.source_url, row?.apply_url]);
}

async function keep(seen, base, ctx, row, wanted = []) {
  const board = boardFor(seen.url || base.url, ctx.boards);
  const built = buildRecord(seen, { title: row?.title ?? base.title ?? null, url: base.url, tab: base.tab ?? null, board, now: ctx.now?.() ?? new Date(), keepClosed: Boolean(ctx.keepClosed && row), wanted });
  const head = { ...base, url: seen.url || base.url, board: board?.key ?? null };
  if (!built.ok) {
    return { ...head, status: 'refused', reason: built.reason, code: built.code, method: seen.method ?? null, ...(built.final_url ? { final_url: built.final_url } : {}) };
  }
  const r = built.record;
  const out = { ...head, method: r.method, selector: r.selector, chars: r.chars, truncated: r.truncated, key: r.key, warnings: r.warnings };
  if (!row) return { ...out, status: 'file', path: writeRecord(ctx.dir, r) };
  try {
    const res = await applyText(ctx.pipe, row, r.text, { force: ctx.force });
    if (res.status === 'different' || res.status === 'unsure') {
      return { ...out, ...res, path: writeRecord(ctx.dir, r), reason: verdictReason(row.id, res) };
    }
    return { ...out, ...res };
  } catch (err) {
    return { ...out, status: 'error', reason: failure(err), db_error: true };
  }
}

async function rowOf(ctx, id) {
  if (id == null) return { row: null };
  try {
    const row = await ctx.pipe.getJob(id, { postingText: true });
    return row ? { row } : { error: `no row #${id}` };
  } catch (err) { return { error: failure(err), db: true }; }
}

/** capture --tabs: read each tab (one Runtime.evaluate, nothing else). */
export async function captureTabs(d, specs, ctx) {
  const pages = await d.pages();
  const results = [];
  for (const spec of specs) {
    const base = { tab: spec.tab, id: spec.id };
    const target = pages.find((p) => tabNumber(p.title) === spec.tab);
    if (!target) { results.push({ ...base, url: null, status: 'error', reason: `no tab [${spec.tab}]` }); continue; }
    const { row, error, db } = await rowOf(ctx, spec.id);
    if (error) { results.push({ ...base, url: target.url, status: 'error', reason: error, db_error: db }); continue; }
    let page;
    try {
      page = await d.attach(target);
      const board = boardFor(target.url, ctx.boards);
      const seen = await page.evaluate(pageExpression(postingFor(board, ctx.config)));
      // the tab's own address is where it ended; the row (N=id) says where the posting was
      results.push(await keep(seen, { ...base, url: target.url }, ctx, row, wantedOf(row)));
    } catch (err) {
      results.push({ ...base, url: target.url, status: 'error', reason: failure(err) });
    } finally {
      page?.close();
    }
  }
  return results;
}

/** capture --urls: one tab of its own, navigated through the list, closed at the end; LinkedIn never opened. */
export async function captureUrls(d, items, ctx) {
  const results = [];
  const random = ctx.random ?? Math.random;
  const delay = ctx.delay ?? DEFAULT_DELAY_MS;
  let tab = null;
  let loaded = 0;
  try {
    for (const item of items) {
      const base = { tab: null, id: item.id ?? null, url: item.url, title: item.title ?? null };
      try { navigableUrl(item.url); } catch (err) { results.push({ ...base, status: 'error', reason: failure(err) }); continue; }
      if (isLinkedin(item.url)) { results.push({ ...base, board: 'linkedin', status: 'skipped', reason: LINKEDIN_SKIPPED }); continue; }
      const { row, error, db } = await rowOf(ctx, item.id);
      if (error) { results.push({ ...base, status: 'error', reason: error, db_error: db }); continue; }
      if (row?.posting_text && !ctx.force) {
        results.push({ ...base, status: 'skipped', reason: `row #${row.id} already has posting_text`, existing_key: postingKey(row.posting_text) });
        continue;
      }
      try {
        if (loaded++) await d.sleep(delay + Math.floor(random() * delay * 0.5));
        tab ??= await d.openTab();
        await d.goto(tab.page, item.url);
        const finalUrl = await tab.page.evaluate('location.href');
        if (isLinkedin(finalUrl)) { results.push({ ...base, board: 'linkedin', status: 'skipped', reason: `redirected to LinkedIn — ${LINKEDIN_SKIPPED}` }); continue; }
        const board = boardFor(finalUrl, ctx.boards);
        const seen = await tab.page.evaluate(pageExpression(postingFor(board, ctx.config)));
        results.push(await keep(seen, { ...base, url: item.url }, ctx, row, wantedOf(row, item.url)));
      } catch (err) {
        results.push({ ...base, status: 'error', reason: failure(err) });
      }
    }
  } finally {
    if (tab) {
      tab.page.close();
      await d.closeTab(tab.id);
    }
  }
  return results.map(({ title: _, ...r }) => r);
}

/** store --ids: the files into the rows, by URL. */
export async function storeIds(pipe, ids, ctx) {
  const records = readRecords(ctx.dir);
  const results = [];
  for (const id of ids) {
    const { row, error, db } = await rowOf({ ...ctx, pipe }, id);
    if (error) { results.push({ id, status: 'error', reason: error, db_error: db }); continue; }
    const found = recordsForRow(row, records);
    if (!found.length) {
      results.push({ id, url: row.source_url ?? null, status: 'missing', reason: 'no captured file for this row\'s source_url / apply_url' });
      continue;
    }
    const { path, record } = found[0];
    const age = (ctx.now?.() ?? new Date()).getTime() - Date.parse(record.captured_at ?? 0);
    if (!(age <= STALE_HOURS * 3600000)) {
      results.push({ id, url: record.url, status: 'stale', path, reason: `the file is older than ${STALE_HOURS} h (captured ${record.captured_at ?? '?'}) — copy the page again (capture --tabs N=${id}); prune drops the file` });
      continue;
    }
    const out = { id, url: record.url, board: record.board, method: record.method, selector: record.selector,
      chars: record.chars, truncated: record.truncated, path, warnings: record.warnings ?? [] };
    try {
      const res = await applyText(pipe, row, record.text, { force: ctx.force });
      if (res.status === 'different' || res.status === 'unsure') {
        results.push({ ...out, ...res, reason: verdictReason(id, res) });
        continue;
      }
      try { unlinkSync(path); } catch { /* gone */ }
      const i = records.findIndex((x) => x.path === path);
      if (i >= 0) records.splice(i, 1);
      results.push({ ...out, ...res, path: null });
    } catch (err) {
      results.push({ ...out, status: 'error', reason: failure(err), db_error: true });
    }
  }
  return results;
}

// ---------------------------------------------------------------- audit / clear

const siteKey = (url) => { try { return new URL(String(url)).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; } };

/**
 * Copies that are not a posting (read only): [{id, site, kind: landing|shared, phrases, group}].
 * `rows`: [{id, source_url, posting_text}].
 */
export function auditCopies(rows) {
  const out = new Map();
  const add = (r, kind, extra) => {
    const id = Number(r.id);
    const cur = out.get(id) ?? { id, site: siteKey(r.source_url), kinds: [], phrases: landingPhrases(r.posting_text) };
    if (!cur.kinds.includes(kind)) cur.kinds.push(kind);
    Object.assign(cur, extra);
    out.set(id, cur);
  };
  const bySite = new Map();
  for (const r of rows) {
    if (!r.posting_text) continue;
    if (landingText(r.posting_text)) add(r, 'landing');
    const site = siteKey(r.source_url);
    if (!site) continue;
    if (!bySite.has(site)) bySite.set(site, []);
    bySite.get(site).push({ r, sh: shingles(r.posting_text), url: canonicalUrl(r.source_url) });
  }
  for (const list of bySite.values()) {
    const near = list.map(() => []);
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        if (list[i].url === list[j].url) continue;
        if (overlap(list[i].sh, list[j].sh) >= SAME_POSTING) { near[i].push(j); near[j].push(i); }
      }
    }
    const done = new Set();
    for (let i = 0; i < list.length; i++) {
      if (done.has(i) || !near[i].length) continue;
      const group = [];
      const stack = [i];
      done.add(i);
      while (stack.length) {
        const x = stack.pop();
        group.push(x);
        for (const y of near[x]) if (!done.has(y)) { done.add(y); stack.push(y); }
      }
      const urls = new Set(group.map((x) => list[x].url));
      if (group.length < 3 || urls.size < 3) continue;
      const ids = group.map((x) => Number(list[x].r.id)).sort((a, b) => a - b);
      for (const x of group) add(list[x].r, 'shared', { group: ids });
    }
  }
  return [...out.values()].sort((a, b) => a.id - b.id);
}

/** clear: back the copies up, then remove them. Returns [{id, status: cleared|nothing|missing|error}]. */
export async function clearCopies(pipe, ids, { backupDir, now = new Date() }) {
  const rows = [];
  const results = [];
  for (const id of ids) {
    const row = await pipe.getJob(id, { postingText: true });
    if (!row) results.push({ id, status: 'missing', reason: `no row #${id}` });
    else if (!row.posting_text) results.push({ id, status: 'nothing', reason: 'no posting_text' });
    else rows.push(row);
  }
  if (!rows.length) return { backup: null, results };
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}-${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`;
  let backup = join(backupDir, `posting-text.${stamp}.json`);
  for (let i = 2; existsSync(backup); i++) backup = join(backupDir, `posting-text.${stamp}-${i}.json`);
  const saved = rows.map((r) => ({ id: Number(r.id), source_url: r.source_url ?? null, posting_text: r.posting_text }));
  writeFileSync(backup, `${JSON.stringify(saved, null, 1)}\n`, { mode: 0o600 });
  chmodSync(backup, 0o600);
  pruneBackups(backupDir, 'posting-text.');
  for (const r of rows) {
    try {
      // "" is NULL in crek-db: the explicit removal (an empty capture never gets here)
      if (!await pipe.updateJob(r.id, { posting_text: '' })) results.push({ id: Number(r.id), status: 'missing', reason: `no row #${r.id}` });
      else results.push({ id: Number(r.id), status: 'cleared', chars: r.posting_text.length, key: postingKey(r.posting_text) });
    } catch (err) {
      results.push({ id: Number(r.id), status: 'error', reason: failure(err), db_error: true });
    }
  }
  return { backup, results: results.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)) };
}

// ---------------------------------------------------------------- CLI

function usageText() {
  return `usage: node crek-posting-text.mjs capture --tabs N[=id],... [options]
       node crek-posting-text.mjs capture --urls <file|-> [--scan NAME] [--delay ms] [options]
       node crek-posting-text.mjs store --ids ID,... [options]
       node crek-posting-text.mjs prune [--older-than 14d] [options]
       node crek-posting-text.mjs audit [options]
       node crek-posting-text.mjs clear --ids ID,... --confirmed [options]

  capture --tabs   copy open tabs, by the [N] prefix of their title (read only: no click, no
                   navigation); N=id writes into row id, plain N into the intermediate file
  capture --urls   backfill: JSON list of {"id","url"} or CREK rows (source_url), "-" = stdin;
                   one background tab of its own, closed at the end; LinkedIn never opened
  store --ids      put the intermediate files into these rows (matched by URL), delete them
  prune            delete intermediate files older than --older-than (default ${DEFAULT_PRUNE})
  audit            read only: the rows whose copy is a home page / list ("landing") or the same
                   text as 2+ other rows of the site under other URLs ("shared") — ids, no texts
  clear            remove the copies of these rows (after a backup in <config dir>/tmp/crek-backups,
                   0600) — with --confirmed, only on the user's word
  --scan NAME      --urls: open the tab in that scan's window (crek-window.mjs scan) instead of
                   CREK's work window
  --delay ms       --urls: pause between pages (default ${DEFAULT_DELAY_MS}, plus up to half of it at random)
  --port P         chrome-shared debugging port (default: env CS_CHROME_PORT, 9226, 9227 — never 9222)
  --dir D          intermediate files (default: <directory of crek.config.json>/tmp/crek-postings)
  --config C       crek.config.json (the database; default ./crek.config.json when present)
  --force          overwrite a row's different posting_text — only on the user's explicit word
  --keep-closed    with N=id / --urls rows: keep the copy of a page that says the posting is closed
                   (its text is usually still there; the backfill of rows applied to needs it)
  --json           machine-readable output`;
}

export function parseArgs(argv) {
  const [cmd, ...args] = argv;
  if (cmd === '-h' || cmd === '--help') throw new UsageError('');
  if (!['capture', 'store', 'prune', 'audit', 'clear'].includes(cmd)) throw new UsageError(cmd ? `unknown command ${cmd}` : 'give a command: capture, store, prune, audit or clear');
  const opt = { cmd, delay: DEFAULT_DELAY_MS, olderThan: DEFAULT_PRUNE };
  const value = (i, name) => {
    const v = args[i];
    if (v === undefined || (v.startsWith('--') && v !== '-')) throw new UsageError(`${name} needs a value`);
    return v;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--tabs') opt.tabs = parseTabs(value(++i, a));
    else if (a === '--urls') opt.urls = value(++i, a);
    else if (a === '--ids') opt.ids = parseIds(value(++i, a));
    else if (a === '--scan') opt.scan = value(++i, a);
    else if (a === '--delay') opt.delay = Number(value(++i, a));
    else if (a === '--port') opt.port = Number(value(++i, a));
    else if (a === '--dir') opt.dir = value(++i, a);
    else if (a === '--config') opt.config = value(++i, a);
    else if (a === '--older-than') opt.olderThan = value(++i, a);
    else if (a === '--force') opt.force = true;
    else if (a === '--keep-closed') opt.keepClosed = true;
    else if (a === '--json') opt.json = true;
    else if (a === '--confirmed') opt.confirmed = true;
    else if (a === '-h' || a === '--help') throw new UsageError('');
    else throw new UsageError(`unknown option ${a}`);
  }
  if (cmd === 'capture' && !opt.tabs === !opt.urls) throw new UsageError('capture takes exactly one of --tabs or --urls');
  if (cmd !== 'capture' && (opt.tabs || opt.urls)) throw new UsageError(`${cmd} takes no --tabs / --urls`);
  if ((cmd === 'store' || cmd === 'clear') && !opt.ids) throw new UsageError(`${cmd} needs --ids`);
  if (cmd !== 'store' && cmd !== 'clear' && opt.ids) throw new UsageError(`${cmd} takes no --ids`);
  if (cmd === 'clear' && !opt.confirmed) throw new UsageError('clear needs --confirmed: the user has seen the rows (audit) and said to remove their copies');
  if (cmd !== 'clear' && opt.confirmed) throw new UsageError('--confirmed goes with clear');
  if (opt.scan !== undefined && !opt.urls) throw new UsageError('--scan goes with capture --urls');
  if (opt.scan !== undefined && !validScanName(opt.scan)) throw new UsageError(`not a scan name: ${opt.scan}`);
  if (!Number.isFinite(opt.delay) || opt.delay < 0) throw new UsageError('--delay takes milliseconds, e.g. --delay 3000');
  if (opt.port !== undefined && !Number.isInteger(opt.port)) throw new UsageError('--port takes a port number');
  opt.ageMs = parseAge(opt.olderThan);
  return opt;
}

function line(r) {
  const who = [r.tab != null ? `[${r.tab}]` : null, r.id != null ? `#${r.id}` : null].filter(Boolean).join(' ') || '-';
  const how = r.method ? `${r.method}${r.selector ? ` (${r.selector})` : ''}` : null;
  const size = r.chars != null ? `${r.chars} chars${r.truncated ? ', truncated' : ''}` : null;
  const key = r.key ? `key ${r.key.slice(0, 12)}${r.existing_key && r.existing_key !== r.key ? ` (row: ${r.existing_key.slice(0, 12)})` : ''}` : null;
  const parts = [who, r.status, how, size, key, r.path, r.reason, r.url].filter((x) => x != null && x !== '');
  return [parts.join(' | '), ...(r.warnings ?? []).map((w) => `  warning: ${w}`)].join('\n');
}

function realDriver(port, { scan } = {}) {
  return {
    pages: () => listPages(port),
    attach: (target) => connect(target.webSocketDebuggerUrl),
    async openTab() {
      let id;
      let ws;
      if (scan) {
        const w = await cdpDriver(port);
        try { id = (await openInScan(w, scan, 'about:blank')).target_id; } finally { await w.release(); }
        ws = `ws://127.0.0.1:${port}/devtools/page/${id}`;
      } else {
        const t = await openWorkTab(port); // in the background, in CREK's work window
        id = t.id;
        ws = t.webSocketDebuggerUrl;
      }
      return { id, page: await connect(ws) };
    },
    goto: (page, url) => goto(page, url),
    closeTab: (id) => closeTab(port, id),
    sleep,
  };
}

/** The CLI. `deps` (tests): {driver, pipe, boards, stdout, stderr, now}. Returns the exit code. */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout ?? ((s) => console.log(s));
  const stderr = deps.stderr ?? ((s) => console.error(s));
  let opt;
  try { opt = parseArgs(argv); } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    if (err.message) stderr(`error: ${err.message}`);
    stderr(usageText());
    return 2;
  }
  const configPath = opt.config ? resolve(opt.config) : existsSync('crek.config.json') ? resolve('crek.config.json') : null;
  let config = null;
  if (configPath) {
    try { config = JSON.parse(readFileSync(configPath, 'utf8')); } catch (err) { stderr(`error: cannot read ${configPath}: ${err.message}`); stderr(usageText()); return 2; }
  }
  const dir = opt.dir ? resolve(opt.dir) : configPath ? join(dirname(configPath), 'tmp', 'crek-postings') : null;
  if (!dir) { stderr('error: give --config crek.config.json (or --dir for the intermediate files)'); stderr(usageText()); return 2; }

  const print = (results) => {
    if (opt.json) stdout(JSON.stringify(results, null, 1));
    else for (const r of results) stdout(line(r));
  };

  if (opt.cmd === 'prune') {
    const r = prune(dir, opt.ageMs);
    if (opt.json) stdout(JSON.stringify({ dir, ...r }, null, 1));
    else stdout(`pruned ${r.deleted} file(s) older than ${opt.olderThan}, kept ${r.kept} — ${dir}`);
    return 0;
  }

  let items = null;
  if (opt.urls) {
    try {
      items = parseUrlList(JSON.parse(opt.urls === '-' ? readFileSync(0, 'utf8') : readFileSync(resolve(opt.urls), 'utf8')));
    } catch (err) { stderr(`error: cannot read the URL list: ${err.message}`); stderr(usageText()); return 2; }
  }
  const needDb = opt.cmd === 'store' || opt.cmd === 'audit' || opt.cmd === 'clear' || opt.tabs?.some((t) => t.id != null) || items?.some((x) => x.id != null);

  // The database first: nothing is read from the browser for a row that cannot be written.
  let pipe = deps.pipe ?? null;
  let ownPipe = false;
  if (needDb && !pipe) {
    try {
      const { resolveDb, openDb } = await import('./crek-db.mjs');
      const where = resolveDb({ config: configPath ?? undefined });
      pipe = await openDb(where.db, { baseDir: where.baseDir });
      ownPipe = true;
    } catch (err) { stderr(`error: no database: ${err.message}`); return 1; }
  }
  const boards = deps.boards ?? JSON.parse(readFileSync(BOARDS_FILE, 'utf8')).boards;
  const ctx = { boards, config, dir, pipe, force: Boolean(opt.force), keepClosed: Boolean(opt.keepClosed), now: deps.now, random: deps.random, delay: opt.delay };
  if (opt.cmd === 'audit' || opt.cmd === 'clear') {
    try {
      if (opt.cmd === 'audit') {
        const found = auditCopies(await pipe.listJobs({ postingText: true }));
        if (opt.json) stdout(JSON.stringify(found, null, 1));
        else if (!found.length) stdout('no copy reads as a home page or list');
        else {
          for (const r of found) stdout(`#${r.id} | ${r.site ?? '-'} | ${r.kinds.join(', ')}${r.phrases.length ? ` | "${r.phrases.join('", "')}"` : ''}${r.group ? ` | same text as ${r.group.filter((x) => x !== r.id).map((x) => `#${x}`).join(' ')}` : ''}`);
          stdout('\nshow these to the user; check a row by its source_url; then clear --ids … --confirmed removes the copies (a backup first)');
        }
        return 0;
      }
      if (!configPath) { stderr('error: clear needs --config crek.config.json (the backup goes next to it)'); return 2; }
      const { backup, results: cleared } = await clearCopies(pipe, opt.ids, { backupDir: join(dirname(configPath), 'tmp', 'crek-backups'), now: deps.now?.() ?? new Date() });
      if (opt.json) stdout(JSON.stringify({ backup, results: cleared }, null, 1));
      else {
        if (backup) stdout(`backup: ${backup}`);
        for (const r of cleared) stdout(`#${r.id} | ${r.status}${r.chars ? ` | ${r.chars} chars` : ''}${r.reason ? ` | ${r.reason}` : ''}`);
      }
      return cleared.some((r) => r.db_error) ? 1 : 0;
    } catch (err) {
      stderr(`error: ${failure(err)}`);
      return 1;
    } finally {
      if (ownPipe) await pipe.close?.();
    }
  }
  let results;
  try {
    if (opt.cmd === 'store') {
      results = await storeIds(pipe, opt.ids, ctx);
    } else {
      let d = deps.driver;
      if (!d) {
        const port = await findChromeSharedPort(opt.port);
        if (!port) {
          stderr(`error: no chrome-shared browser answered (tried ${(opt.port ? [opt.port] : CHROME_SHARED_PORTS).join(', ')}). `
            + 'Is the chrome-shared plugin running? Its browser starts on the first call of its tools.');
          return 1;
        }
        d = realDriver(port, { scan: opt.scan });
      }
      results = opt.tabs ? await captureTabs(d, opt.tabs, ctx) : await captureUrls(d, items, ctx);
    }
  } finally {
    if (ownPipe) await pipe.close?.();
  }
  print(results);
  return results.some((r) => r.db_error) ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
