// SPDX-License-Identifier: GPL-3.0-only
/**
 * crek-landing — did the browser land on the posting, or somewhere else? An expired posting often
 * does not say "closed": the board redirects to its home page, a list of offers, a search, the
 * company's page or an error page, and that page's text must never be kept as the posting's copy.
 *
 * redirectOf(wanted, final) compares the URL a posting was opened at with the URL the page ended
 * on. Allowed — the same posting:
 *   - the same address up to the scheme, "www.", a trailing slash, the query and the fragment
 *     (http → https, tracking parameters, "?s=…"), or the same canonicalUrl (crek-refs.mjs);
 *   - another path of the same site that keeps the posting's id (a number of 4+ digits, a mixed
 *     id of 6+ characters, a UUID — "/szczegoly/praca/x,oferta,<uuid>" → "/praca/x,oferta,<uuid>",
 *     "/j/A0F0…" → "/acme/j/A0F0…", "/job/34559/old-slug" → "/job/34559/new-slug");
 *   - a page that itself looks like one posting (its last path part an id or a slug of three or
 *     more words, or an id parameter such as gh_jid) — a short link resolved, an aggregator handing
 *     over to the employer's ATS ("grnh.se/…" → "…/jobs/6256034004"): kept with a warning, the
 *     title check of the copy still applies.
 * Refused — "redirected", the posting is gone as far as the copy goes (the final URL is the proof):
 *   an error / not-found page ("?error=true", "?not_found=true", "/404", "/offer-not-found/…"), the
 *   home page ("/", "/pl", "/en-us"), a page above the posting (the company's page, the board's
 *   list: a prefix of the posting's path), a list or search page (".../jobs", "/careers",
 *   "/remote-jobs", "…-jobs", "?q=…"), or another page with nothing of the posting in its URL.
 *
 * landingOf(url) is the same check of one URL alone (a tab copied without its row: the posting's
 * URL is not known). landingText(text) recognises the text of a board's home page or list by its
 * phrases ("Post a job", "Dodaj ogłoszenie", "43,726 jobs posted", …): two different ones and no
 * JobPosting data on the page — a posting's own text never has two of them.
 */

const LOCALE = /^[a-z]{2}(?:[-_][a-z]{2,4})?$/i;
const ERROR_SEGMENT = /^(?:404|410|500|error|errors|not-?found|page-not-found|(?:offer|job|posting)-not-found|expired|gone)$/i;
const ERROR_PARAM = /^(?:error|err|not_?found|notfound|404|expired)$/i;
const LISTING_SEGMENT = /^(?:jobs?|careers?|kariera|praca|prace|oferty(?:-pracy)?|ogloszenia|offers?|job-offers|vacancies|openings|positions|opportunities|remote-jobs|search|szukaj|wyszukiwanie|results|categories|category|companies|company|browse|all|list|index(?:\.\w+)?|home)$/i;
const LISTING_SUFFIX = /(?:-jobs|-oferty|-praca|-careers)$/i;
const SEARCH_PARAM = /^(?:q|query|keywords?|kw|search|phrase|s)$/i;
const ID_PARAM = /^(?:gh_jid|jk|vjk|currentjobid|jobid|job_id|job|id|offerid|offer_id|posting_id|reqid|req_id|requisitionid|oferta)$/i;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function parse(url) {
  try {
    const u = new URL(String(url));
    if (!/^https?:$/.test(u.protocol)) return null;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    let segs = u.pathname.split('/').map((s) => { try { return decodeURIComponent(s); } catch { return s; } }).filter(Boolean);
    const path = `/${segs.join('/')}`.toLowerCase();
    const params = [...u.searchParams].filter(([, v]) => v !== '');
    // the posting part of the path: without locale prefixes and a trailing "apply"
    segs = segs.filter((s, i) => !(i < 2 && LOCALE.test(s)));
    if (segs.length > 1 && /^apply$/i.test(segs[segs.length - 1])) segs = segs.slice(0, -1);
    return { host, path, segs, params, href: u.href };
  } catch { return null; }
}

/** The ids in a URL: UUIDs, numbers of 4+ digits (not a year), mixed ids of 6+ characters. */
function ids(p) {
  const out = new Set();
  const parts = [...p.segs, ...p.params.filter(([k]) => ID_PARAM.test(k)).map(([, v]) => v)];
  for (const part of parts) {
    for (const m of part.matchAll(UUID)) out.add(m[0].toLowerCase());
    for (const t of part.replace(UUID, ' ').split(/[^a-z0-9]+/i)) {
      if (/^\d{4,}$/.test(t) && !/^(?:19|20)\d\d$/.test(t)) out.add(t.toLowerCase());
      else if (t.length >= 6 && /\d/.test(t) && /[a-z]/i.test(t)) out.add(t.toLowerCase());
    }
  }
  return out;
}

const hasIdParam = (p) => p.params.some(([k]) => ID_PARAM.test(k));

/** One URL alone: {what, url} when it is an error page, the home page or a list, else null. */
export function landingOf(url) {
  const p = parse(url);
  if (!p) return null;
  const last = p.segs[p.segs.length - 1] ?? '';
  if (p.segs.some((s) => ERROR_SEGMENT.test(s) || /^(?:offer|job)-not-found/i.test(s))
    || p.params.some(([k, v]) => ERROR_PARAM.test(k) || (/^(?:error|status|code)$/i.test(k) && /^(?:404|410|true)$/i.test(v)))) {
    return { what: 'an error / not-found page', url: p.href };
  }
  if (!p.segs.length && !hasIdParam(p)) return { what: 'the home page', url: p.href };
  if (ids(p).size) return null; // an id in the address ("/jobs/2614/job"): one posting
  if (p.params.some(([k]) => SEARCH_PARAM.test(k))) return { what: 'a search page', url: p.href };
  if (LISTING_SEGMENT.test(last) || LISTING_SUFFIX.test(last)) return { what: 'a list of offers', url: p.href };
  return null;
}

/** Does this URL look like one posting's page (an id, a slug of 3+ words, an id parameter)? */
function postingLike(p) {
  if (hasIdParam(p) || ids(p).size) return true;
  const last = p.segs[p.segs.length - 1] ?? '';
  return last.split(/[-_]+/).filter(Boolean).length >= 3 && last.length >= 15;
}

/**
 * The posting opened at `wanted` (one URL or a list: source_url, apply_url) ended on `final`:
 * null — the same page; {ok: true, warning} — another page that looks like the same posting;
 * {ok: false, what, url, reason} — redirected away from the posting (see the header).
 */
export function redirectOf(wanted, final, { canonical = null } = {}) {
  const f = parse(final);
  if (!f) return null;
  const list = (Array.isArray(wanted) ? wanted : [wanted]).map(parse).filter(Boolean);
  if (!list.length) {
    // the posting's own URL unknown (a tab copied without its row): the page's address alone
    const l = landingOf(final);
    return l ? { ok: false, ...l, reason: `the page is ${l.what} (${l.url}), not one posting — a closed posting redirects there` } : null;
  }
  for (const w of list) {
    if (w.host === f.host && w.path.replace(/\/+$/, '') === f.path.replace(/\/+$/, '')) return null;
    if (canonical && canonical(w.href) && canonical(w.href) === canonical(f.href)) return null;
  }
  const refuse = (what) => ({ ok: false, what, url: f.href, reason: `redirected to ${what} (${f.href}) — the posting is probably closed` });
  const l = landingOf(final);
  if (l) return refuse(l.what);
  for (const w of list) {
    if (w.host === f.host && f.segs.length && f.path.length < w.path.length && w.path.startsWith(`${f.path}/`)) return refuse('a page above the posting (the company or the list)');
  }
  const mine = ids(f);
  if (list.some((w) => [...ids(w)].some((x) => mine.has(x)))) return null;
  if (postingLike(f)) return { ok: true, warning: `redirected to ${f.href} — check it is the same posting` };
  return refuse('another page, nothing of the posting in its address');
}

const LANDING_PHRASES = [
  /\bpost a job\b/i,
  /\bdodaj ogłoszenie\b/i,
  /\bznajdź pracę\b/i,
  /\b\d[\d,. ]*\s+(?:remote )?(?:jobs|offers|job offers|ofert\p{L}*)\s+(?:posted|found|available|online)\b/iu,
  /\bnajpopularniejsze (?:specjalizacje|technologie|lokalizacje|miasta)\b/i,
  /\bview (?:all )?openings\b/i,
  /\bhire (?:top )?talent\b/i,
  /\blatest post\b/i,
  /\bpopular searches\b/i,
  /\b(?:latest|newest|featured) (?:remote )?jobs\b/i,
  /\bnajnowsze oferty\b/i,
  /\bjobs? by (?:category|location)\b/i,
];

/** The phrases of a board's home page or list found in a text (two or more: not a posting). */
export function landingPhrases(text) {
  const s = String(text ?? '');
  return LANDING_PHRASES.map((re) => s.match(re)?.[0]).filter(Boolean);
}

/** A text that reads as a board's home page or list: {phrases} or null. */
export function landingText(text) {
  const phrases = landingPhrases(text);
  return phrases.length >= 2 ? { phrases } : null;
}
