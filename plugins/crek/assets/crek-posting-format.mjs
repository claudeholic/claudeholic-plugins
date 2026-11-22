// SPDX-License-Identifier: GPL-3.0-only
/**
 * crek-posting-format — the one definition of "CREK posting text", the format of jobs.posting_text
 * (the posting's own text, copied from the page by crek-posting-text.mjs, never retyped by a model):
 *
 *   - paragraphs separated by one empty line, a single line break kept as a line break;
 *   - **bold** and *italic*;
 *   - lists as "- " and "1. " lines, nested by two spaces per level;
 *   - section headings as "## Heading" on a line of their own;
 *   - tables flattened to one line per row, cells joined with " | ";
 *   - a link as its text only (no URL); no images, no HTML, no attributes; emoji stay.
 *
 * Pure functions only (no browser, no database), shared by crek-db.mjs (normalisation, the length
 * limit and the HTML check on every write), crek-match.mjs and crek-dedupe-check.mjs (comparisons
 * run on the plain form, so formatting never changes a reference number, a shingle or a score) and
 * crek-posting-text.mjs (the copy itself). The DOM walker that produces the format lives in
 * crek-posting-walker.mjs.
 */
import { createHash } from 'node:crypto';

/** Longest posting_text stored; longer copies are cut with TRUNCATION_MARK at the end. */
export const POSTING_TEXT_LIMIT = 100000;
export const TRUNCATION_MARK = `[… truncated by CREK at ${POSTING_TEXT_LIMIT} characters]`;

export class PostingTextError extends Error {}

// HTML structure, not a tag named in a sentence: a frontend posting may well ask for "semantic
// <header>, <nav> and <main>". So it counts closing tags, tags with attributes and line breaks,
// and a script or style element with its end.
const TAGS = 'p|div|br|li|ul|ol|strong|b|em|i|u|span|a|h[1-6]|table|thead|tbody|tr|td|th|section|article|header|footer|nav|main|img|font|blockquote|pre|code|hr|dl|dt|dd';
const CLOSING = new RegExp(`</(?:${TAGS})\\s*>`, 'gi');
const WITH_ATTRS = new RegExp(`<(?:${TAGS})\\s+[a-z-]+\\s*=\\s*["']?[^<>]*>`, 'gi');
const BREAKS = /<br\s*\/?>/gi;
const ELEMENT = /<(script|style|iframe)\b[^>]*>[\s\S]*?<\/\1\s*>/i;
const HTML_ENTITY = /&(?:nbsp|amp|lt|gt|quot|#\d{2,5}|#x[0-9a-f]{2,4});/gi;

/** True when the text looks like HTML rather than CREK posting text. */
export function looksLikeHtml(text) {
  const s = String(text ?? '');
  if (ELEMENT.test(s)) return true;
  const closing = s.match(CLOSING)?.length ?? 0;
  const attrs = s.match(WITH_ATTRS)?.length ?? 0;
  const breaks = s.match(BREAKS)?.length ?? 0;
  // A posting may quote a tag or two ("<div class=\"a\">", two <br>); real HTML closes its tags.
  if (closing >= 2 || attrs >= 3 || breaks >= 3 || (closing >= 1 && closing + attrs + breaks >= 3)) return true;
  return closing + attrs + breaks >= 1 && (s.match(HTML_ENTITY)?.length ?? 0) >= 2;
}

/**
 * Whitespace and control characters only — formatting marks are never touched: CRLF → LF, NFC,
 * control characters other than \n dropped, a tab as two spaces, no-break and other Unicode spaces
 * as a space, spaces at the END of each line dropped (leading spaces carry list nesting), at most
 * one empty line in a row, no empty lines at the start or the end.
 */
export function normalizePostingText(text) {
  let s = String(text ?? '').replace(/\r\n?/g, '\n').normalize('NFC');
  s = s.replace(/\t/g, '  ').replace(/[  -   　]/g, ' ');
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u0009\u000b-\u001f\u007f​﻿]/g, '');
  s = s.split('\n').map((l) => l.replace(/\s+$/, '')).join('\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.replace(/^\n+/, '').replace(/\n+$/, '');
}

/** Cut to the limit at a line (or word) boundary, without leaving an unpaired "**", and mark it. */
function truncate(s, limit) {
  const room = limit - TRUNCATION_MARK.length - 2;
  let cut = s.slice(0, room);
  const nl = cut.lastIndexOf('\n');
  if (nl > room * 0.9) cut = cut.slice(0, nl);
  else {
    const sp = cut.lastIndexOf(' ');
    if (sp > room * 0.9) cut = cut.slice(0, sp);
  }
  // Every line's "**" must pair up: drop a trailing unpaired one on the last line.
  const lines = cut.split('\n');
  const last = lines[lines.length - 1];
  if (((last.match(/\*\*/g) ?? []).length) % 2 === 1) {
    const i = last.lastIndexOf('**');
    lines[lines.length - 1] = last.slice(0, i) + last.slice(i + 2);
  }
  return `${lines.join('\n').replace(/\s+$/, '')}\n\n${TRUNCATION_MARK}`;
}

/**
 * The value stored in posting_text: normalised, at most POSTING_TEXT_LIMIT characters (with the
 * mark), never HTML. Returns {text, truncated}; null / '' gives {text: null}. Throws
 * PostingTextError for HTML or a non-string.
 */
export function postingTextValue(value, { limit = POSTING_TEXT_LIMIT } = {}) {
  if (value === null || value === undefined || value === '') return { text: null, truncated: false };
  if (typeof value !== 'string') throw new PostingTextError('posting_text must be a string (CREK posting text)');
  if (looksLikeHtml(value)) {
    throw new PostingTextError('posting_text must be CREK posting text, not HTML — copy it with crek-posting-text.mjs capture');
  }
  const s = normalizePostingText(value);
  if (!s) return { text: null, truncated: false };
  if (s.length <= limit) return { text: s, truncated: false };
  return { text: truncate(s, limit), truncated: true };
}

/**
 * The plain form: no "## ", no list markers, no "**" / "*" formatting marks (only paired marks at
 * word edges — "C*", "a*b", "5 * 3" stay), " | " as a space; lines kept. Idempotent.
 * Comparisons, reference numbers and full-text search use this, never the raw text.
 */
export function toPlain(text) {
  let s = String(text ?? '');
  if (s.includes(TRUNCATION_MARK)) s = s.split(TRUNCATION_MARK).join('');
  s = s.replace(/^[ \t]*#{1,6}[ \t]+/gm, '');
  s = s.replace(/^[ \t]*(?:[-•‣◦▪]|\d{1,3}[.)])[ \t]+/gm, '');
  s = s.replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, '$1');
  s = s.replace(/(^|[\s([{"'„«])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?=$|[\s.,;:!?)\]}"'”»])/gm, '$1$2');
  s = s.replace(/[ \t]+\|[ \t]+/g, ' ');
  return s.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Polish diacritics folded, so "Inżynier" and "Inzynier" give the same words.
const FOLD = { ą: 'a', ć: 'c', ę: 'e', ł: 'l', ń: 'n', ó: 'o', ś: 's', ź: 'z', ż: 'z' };
const fold = (s) => String(s ?? '').toLowerCase().replace(/[ąćęłńóśźż]/g, (c) => FOLD[c]);

/** Lowercase folded words of the plain form. */
export function plainWords(text) {
  return fold(toPlain(text)).split(/[^\p{L}\p{N}+#]+/u).filter(Boolean);
}

/**
 * A key that is the same for the same posting text whatever its formatting, whitespace or case:
 * sha256 of the plain words. "Same text" in the plugin means the same key.
 */
export function postingKey(text) {
  const w = plainWords(text);
  if (!w.length) return null;
  return createHash('sha256').update(w.join(' ')).digest('hex');
}

/** 32-bit FNV-1a. */
function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** Shingles of `k` consecutive words of the plain form, hashed to 32 bits. */
export function shingles(text, k = 5) {
  const w = plainWords(text);
  const out = new Set();
  if (w.length < k) {
    if (w.length) out.add(fnv1a(w.join(' ')));
    return out;
  }
  for (let i = 0; i + k <= w.length; i++) out.add(fnv1a(w.slice(i, i + k).join(' ')));
  return out;
}

/**
 * How much of the shorter text is in the longer one: |A ∩ B| / min(|A|, |B|), 0..1. Containment,
 * not Jaccard — an agency adds its own intro and footer around the client's text. `ignore` is a set
 * of shingles common to many postings (privacy clauses, a board's footer) left out of both sides.
 */
export function containment(a, b, ignore = null) {
  const A = ignore ? [...a].filter((x) => !ignore.has(x)) : [...a];
  const B = ignore ? new Set([...b].filter((x) => !ignore.has(x))) : b;
  const min = Math.min(A.length, B.size);
  if (!min) return 0;
  let n = 0;
  for (const x of A) if (B.has(x)) n++;
  return n / min;
}

/**
 * The thresholds every comparison of two posting texts uses — the copy (crek-posting-text.mjs),
 * the archive check (crek-match.mjs), the repeats check (crek-dedupe-check.mjs): never exact
 * equality, because a page carries things that change (a counter, a date, a typo fixed).
 *   overlap >= SAME_POSTING in BOTH directions — the same posting (edited at most): shared / the
 *     longer text, so a section added or cut is a change, never "the same";
 *   containment >= UNSURE_POSTING — most likely the same (one text holds most of the other: an
 *     agency's intro and footer, a section added, a fragment): the user decides;
 *   below — another text.
 */
export const SAME_POSTING = 0.95;
export const UNSURE_POSTING = 0.8;

/** Shared shingles / the larger set — symmetric: 1 only when neither text has anything more. */
export function overlap(a, b) {
  const max = Math.max(a.size, b.size);
  if (!max) return 0;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n / max;
}

/** {similarity (symmetric), containment, verdict: same | unsure | different} of two texts. */
export function compareTexts(a, b) {
  const ka = postingKey(a);
  const kb = postingKey(b);
  if (ka && ka === kb) return { similarity: 1, containment: 1, verdict: 'same' };
  const sa = shingles(a);
  const sb = shingles(b);
  const similarity = overlap(sa, sb);
  const contained = containment(sa, sb);
  const verdict = similarity >= SAME_POSTING ? 'same' : contained >= UNSURE_POSTING || similarity >= UNSURE_POSTING ? 'unsure' : 'different';
  return { similarity, containment: contained, verdict };
}
