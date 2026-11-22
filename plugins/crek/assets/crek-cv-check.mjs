#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
/**
 * crek-cv-check — the content gate for tailored CVs: forbidden phrases from cv.rules, and the stamp
 * that ties a PDF to the check it passed, to the master CV it was built from and to one job.
 *
 *   node crek-cv-check.mjs --config C --html <file> [--text] [--json]       before showing the CV
 *   node crek-cv-check.mjs --config C --pdf <file> [--stamp S] [--text] [--json]
 *   node crek-cv-check.mjs --config C --pdf <file> --job ID --upload [--stamp S] [--recheck] [--json]
 *                                                                            right before upload_file
 *   node crek-cv-check.mjs --config C --mark-sent <pdf> --job ID [--stamp S] [--json]
 *                                                                            after the confirmation page
 *   node crek-cv-check.mjs --config C --rules [--json]       every rule, for the LLM review of the text
 *
 * Why: a ban the candidate adds to the config (a claim withdrawn from the master CV, a team size
 * never led) is worth nothing if a CV written from memory or from an old variant still carries it.
 * The mechanical part of the gate lives here and in html-to-pdf.mjs; the paraphrases a phrase list
 * cannot see are left to the LLM review of the visible text against the prose of every rule.
 *
 * cv.rules — ONE list, each item either a string (prose, read by the LLM review only) or
 *   {"rule": "prose (required)", "forbid": [...], "since": "YYYY-MM-DD"}
 * A `forbid` entry is a string — a literal phrase, case-insensitive, any run of whitespace in it
 * matches any run of whitespace in the CV, and it matches at word edges only (a phrase starting or
 * ending with a letter or digit is not found inside a longer word) — or, for advanced use, a regular
 * expression {"regex": "...", "flags": "i"} (flags from i, m, s, u; matched as written, no word edges
 * added). `since` records when the ban was added; it is information, every CV is checked against
 * every ban.
 *
 * Visible text: from <body> only, without <script>, <style>, <template>, <head> and comments, entities
 * decoded, whitespace collapsed (a docstring in build_cv.py saying "no Foo" never trips the check —
 * only what the employer can read does). Content hidden with CSS still counts as visible: keep the CV
 * free of hidden text. A PDF is read with pdftotext (poppler-utils); without it, the text of the HTML
 * in the stamp's directory whose SHA-256 the stamp records.
 *
 * The stamp, crek-build.json next to the PDF (written by html-to-pdf.mjs --config --job):
 *   {format: 1, plugin_version, base: "plugin-template", job_id, cv_dir, built_at, master_sha256,
 *    master_source_sha256?, rules_sha256, html_sha256, pdf_sha256, pdf_name,
 *    check: {passed, at, hits: []}, sent_at: null}
 * The upload check finds it next to the file, at --stamp, or (for a copy in the workspace) in the
 * cv.dir subdirectory whose stamp records the file's SHA-256. It refuses: no stamp, a file that is
 * not the one checked (SHA-256), a stamp for another job, a CV already sent (an old PDF is never sent
 * again — build a new one), a master CV (or its source document) changed since the build, rules
 * changed since the check (--recheck re-checks the PDF against the current rules and updates the
 * stamp, when nothing else is wrong), a forbidden phrase in the PDF text, a file name other than
 * <First>_<Last>_CV.pdf, a PDF Title other than "<First> <Last> - CV" (pdfinfo; skipped with a note
 * when it is not installed).
 *
 * Exit codes: 0 OK; 1 forbidden phrase found; 2 usage or config error; 3 stale stamp (the master CV
 * or the rules changed — rebuild, or re-check); 4 not the checked file, wrong job, already sent, no
 * stamp, wrong file name or Title. With several problems the code is the first of 4, 3, 1.
 *
 * Env: CREK_PDFTOTEXT, CREK_PDFINFO — the binaries (default pdftotext, pdfinfo on PATH).
 */
import { readFileSync, writeFileSync, renameSync, existsSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolve, dirname, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const STAMP_NAME = 'crek-build.json';
export const STAMP_FORMAT = 1;
export const BASE = 'plugin-template';
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

// ---------------------------------------------------------------- visible text

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ',
  thinsp: ' ', shy: '­', zwj: '‍', zwnj: '‌', bull: '•', middot: '·',
  mdash: '—', ndash: '–', minus: '−', hellip: '…', lsquo: '‘', rsquo: '’',
  sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', laquo: '«', raquo: '»',
  copy: '©', reg: '®', trade: '™', deg: '°', plusmn: '±', times: '×',
  divide: '÷', euro: '€', pound: '£', cent: '¢', yen: '¥', sect: '§',
  para: '¶', larr: '←', rarr: '→', uarr: '↑', darr: '↓', harr: '↔',
  aacute: 'á', Aacute: 'Á', eacute: 'é', Eacute: 'É', iacute: 'í', Iacute: 'Í',
  oacute: 'ó', Oacute: 'Ó', uacute: 'ú', Uacute: 'Ú', auml: 'ä', Auml: 'Ä',
  ouml: 'ö', Ouml: 'Ö', uuml: 'ü', Uuml: 'Ü', szlig: 'ß', ccedil: 'ç',
  Ccedil: 'Ç', ntilde: 'ñ', Ntilde: 'Ñ', agrave: 'à', egrave: 'è', ecirc: 'ê',
};

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi, (all, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(n); } catch { return all; }
    }
    return Object.hasOwn(ENTITIES, e) ? ENTITIES[e] : all;
  });
}

/** Text as compared: NFKC (ligatures from pdftotext, "ﬁ" → "fi"), no soft hyphens or zero-width
 *  characters, every run of whitespace one space. */
export function normalizeText(s) {
  // Every dash-like hyphen (U+2010 hyphen, U+2011 non-breaking, U+2012 figure dash, U+2212 minus)
  // is "-": a CV typesetter's "AI‑assisted" is the phrase "AI-assisted".
  return String(s).normalize('NFKC').replace(/[­​-‍⁠﻿]/g, '').replace(/[\u2010-\u2012\u2212]/g, '-').replace(/\s+/g, ' ').trim();
}

const BLOCK = 'address|article|aside|blockquote|br|caption|dd|div|dl|dt|fieldset|figcaption|figure|footer|form|'
  + 'h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul';

/** The text a reader of the rendered HTML sees: <body> only, without scripts, styles, templates,
 *  the head and comments; block elements separate words, inline ones (<b>, <span>) do not. */
export function visibleText(html) {
  let s = String(html).replace(/<!--[\s\S]*?(-->|$)/g, ' ');
  s = s.replace(/<(script|style|template|noscript|head)\b[\s\S]*?(<\/\1\s*>|$)/gi, ' ');
  const body = s.match(/<body\b[^>]*>([\s\S]*?)(<\/body\s*>|$)/i);
  if (body) s = body[1];
  s = s.replace(new RegExp(`</?(?:${BLOCK})\\b[^>]*>`, 'gi'), ' ');
  s = s.replace(/<[^>]*>/g, '');
  return normalizeText(decodeEntities(s));
}

// ---------------------------------------------------------------- rules and forbid patterns

const RULE_KEYS = ['rule', 'forbid', 'since'];
const REGEX_KEYS = ['regex', 'flags'];
const WORD = /[\p{L}\p{N}]/u;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

function validDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** A literal phrase → a RegExp: case-insensitive, whitespace-insensitive, at word edges. */
export function phraseRegex(phrase) {
  const p = normalizeText(phrase);
  // A space and a hyphen between two words are one and the same gap: "agent workflows" also
  // finds "Agent-workflows" and "agent - workflows".
  let src = p.split(/\s+|(?<=\S)-(?=\S)/).map(escapeRe).join('(?:\\s*-\\s*|\\s+)');
  if (WORD.test(p[0])) src = `(?<![\\p{L}\\p{N}])${src}`;
  if (WORD.test(p[p.length - 1])) src = `${src}(?![\\p{L}\\p{N}])`;
  return new RegExp(src, 'giu');
}

/** The prose of a rule item (string or object), or null. */
export function ruleText(item) {
  if (typeof item === 'string') return item;
  return obj(item) && typeof item.rule === 'string' ? item.rule : null;
}

/**
 * cv.rules → {entries: [{rule_index, rule, since, kind: "phrase"|"regex", source, re}], errors: [],
 * warnings: []}. Errors make the gate refuse (a ban that cannot be checked is not a ban).
 */
export function compileForbid(rules) {
  const entries = [];
  const errors = [];
  const warnings = [];
  if (rules === undefined || rules === null) return { entries, errors, warnings };
  if (!Array.isArray(rules)) {
    errors.push('cv.rules must be an array (strings, or objects {rule, forbid, since})');
    return { entries, errors, warnings };
  }
  rules.forEach((item, i) => {
    const at = `cv.rules[${i}]`;
    if (typeof item === 'string') {
      if (!item.trim()) warnings.push(`${at} is an empty string — remove it`);
      return;
    }
    if (!obj(item)) { errors.push(`${at} must be a string or an object {rule, forbid, since}`); return; }
    for (const k of Object.keys(item)) {
      if (!RULE_KEYS.includes(k)) errors.push(`${at}.${k} is not a known field — expected ${RULE_KEYS.join(', ')}`);
    }
    if (typeof item.rule !== 'string' || !item.rule.trim()) errors.push(`${at} needs "rule": the prose of the rule (the LLM review reads it)`);
    if (item.since !== undefined && !validDate(item.since)) errors.push(`${at}.since is ${JSON.stringify(item.since)} — expected a date YYYY-MM-DD`);
    if (item.forbid === undefined) return;
    if (!Array.isArray(item.forbid)) { errors.push(`${at}.forbid must be an array of phrases (or {"regex": ...} objects)`); return; }
    item.forbid.forEach((f, j) => {
      const fat = `${at}.forbid[${j}]`;
      const base = { rule_index: i, rule: typeof item.rule === 'string' ? item.rule : '', since: item.since ?? null };
      if (typeof f === 'string') {
        if (!normalizeText(f)) { errors.push(`${fat} is an empty phrase`); return; }
        entries.push({ ...base, kind: 'phrase', source: normalizeText(f), re: phraseRegex(f) });
        return;
      }
      if (!obj(f)) { errors.push(`${fat} must be a phrase (string) or {"regex": "...", "flags": "i"}`); return; }
      for (const k of Object.keys(f)) {
        if (!REGEX_KEYS.includes(k)) errors.push(`${fat}.${k} is not a known field — expected ${REGEX_KEYS.join(', ')}`);
      }
      if (typeof f.regex !== 'string' || !f.regex) { errors.push(`${fat}.regex must be a non-empty string`); return; }
      const flags = f.flags ?? '';
      if (typeof flags !== 'string' || !/^[imsu]*$/.test(flags) || new Set(flags).size !== flags.length) {
        errors.push(`${fat}.flags is ${JSON.stringify(f.flags)} — use letters from i, m, s, u, each once`);
        return;
      }
      let re;
      try { re = new RegExp(f.regex, `${flags}g`); } catch (err) {
        errors.push(`${fat}.regex is not a valid regular expression: ${err.message}`);
        return;
      }
      if (new RegExp(f.regex, flags).test('')) { errors.push(`${fat}.regex matches an empty string — it would hit everywhere`); return; }
      entries.push({ ...base, kind: 'regex', source: `/${f.regex}/${flags}`, re });
    });
  });
  return { entries, errors, warnings };
}

/** Every forbidden match in text → [{rule_index, rule, pattern, match, context}]. */
export function findHits(text, entries, { context = 40, maxPerPattern = 20 } = {}) {
  const t = normalizeText(text);
  const hits = [];
  for (const e of entries) {
    e.re.lastIndex = 0;
    let n = 0;
    for (const m of t.matchAll(e.re)) {
      if (!m[0]) continue;
      const a = Math.max(0, m.index - context);
      const b = Math.min(t.length, m.index + m[0].length + context);
      hits.push({
        rule_index: e.rule_index, rule: e.rule, pattern: e.source, match: m[0],
        context: `${a > 0 ? '…' : ''}${t.slice(a, b)}${b < t.length ? '…' : ''}`,
      });
      if (++n >= maxPerPattern) break;
    }
  }
  return hits;
}

/** SHA-256 of the rules as configured — any change in cv.rules (prose included) changes it. */
export function rulesSha(cfg) {
  return sha256(JSON.stringify(cfg?.cv?.rules ?? []));
}

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}
export const fileSha = (path) => sha256(readFileSync(path));

/** Problems in cv.rules (and the removed cv.build_template) for crek-config-check: {errors, warnings, notes}. */
export function cvRulesProblems(cfg) {
  const errors = [];
  const warnings = [];
  const notes = [];
  const cv = obj(cfg?.cv);
  if (!cv) return { errors, warnings, notes };
  if (cv.build_template !== undefined) {
    warnings.push('cv.build_template was removed in 1.13 — every CV is built from the plugin template and the master CV '
      + '(the CV directories are the archive of what was sent, never a starting point); delete cv.build_template');
  }
  if (cv.rules === undefined) return { errors, warnings, notes };
  if (!Array.isArray(cv.rules)) {
    warnings.push('cv.rules is not an array — the CV gate refuses to run until it is a list (strings, or objects {rule, forbid, since})');
    return { errors, warnings, notes };
  }
  const c = compileForbid(cv.rules);
  errors.push(...c.errors);
  warnings.push(...c.warnings);
  if (cv.rules.length && !cv.rules.some((r) => obj(r) && Array.isArray(r.forbid) && r.forbid.length)) {
    notes.push('no cv.rules item has "forbid" — bans are checked by the LLM review only; '
      + 'add {"rule": "...", "forbid": ["exact phrase"]} for a claim that must never appear');
  }
  return { errors, warnings, notes };
}

// ---------------------------------------------------------------- names

/** ASCII fold for file names: Polish (and other Latin) letters lose their diacritics. */
export function asciiFold(s) {
  const map = { ł: 'l', Ł: 'L', ß: 'ss', æ: 'ae', Æ: 'AE', ø: 'o', Ø: 'O', đ: 'd', Đ: 'D', þ: 'th', Þ: 'Th', œ: 'oe', Œ: 'OE' };
  return String(s).replace(/[łŁßæÆøØđĐþÞœŒ]/g, (c) => map[c]).normalize('NFD').replace(/[̀-ͯ]/g, '');
}

/** candidate.name → {file: "First_Last_CV.pdf", titles: ["First Last - CV", folded variant]}. */
export function neutralNames(name) {
  const words = normalizeText(name ?? '').split(' ').filter(Boolean);
  const fileWords = words.map((w) => asciiFold(w).replace(/[^A-Za-z0-9-]/g, '')).filter(Boolean);
  const title = `${words.join(' ')} - CV`;
  return { file: `${fileWords.join('_')}_CV.pdf`, titles: [...new Set([title, `${fileWords.join(' ')} - CV`])] };
}

// ---------------------------------------------------------------- stamp

/** The stamp at path → object, or null when there is none. Throws on unreadable or foreign JSON. */
export function readStamp(path) {
  if (!existsSync(path)) return null;
  let s;
  try { s = JSON.parse(readFileSync(path, 'utf8')); } catch (err) { throw new Error(`${path} is not valid JSON — ${err.message}`); }
  if (!obj(s) || s.format !== STAMP_FORMAT) throw new Error(`${path} is not a crek build stamp (format ${STAMP_FORMAT})`);
  return s;
}

/** Write the stamp atomically (temporary file + rename). */
export function writeStamp(path, stamp) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(stamp, null, 2)}\n`);
  renameSync(tmp, path);
}

export function pluginVersion() {
  try { return JSON.parse(readFileSync(join(HERE, '..', '.claude-plugin', 'plugin.json'), 'utf8')).version ?? null; } catch { return null; }
}

/** Load crek.config.json → {cfg, configDir, configPath}; throws with a readable message. */
export function loadConfig(configPath) {
  const p = resolve(configPath);
  let cfg;
  try { cfg = JSON.parse(readFileSync(p, 'utf8')); } catch (err) {
    throw new Error(existsSync(p) ? `${p} is not valid JSON — ${err.message}` : `${p} does not exist`);
  }
  if (!obj(cfg)) throw new Error(`${p} must hold a JSON object`);
  return { cfg, configDir: dirname(p), configPath: p };
}

/** SHA-256 of cv.master and cv.master_source (null when unset) — throws when cv.master is missing. */
export function masterShas(cfg, configDir) {
  const master = cfg?.cv?.master;
  if (!master) throw new Error('cv.master is not set — a CV is checked against the master CV it was built from');
  const mp = resolve(configDir, master);
  if (!existsSync(mp)) throw new Error(`cv.master points at ${mp}, which does not exist`);
  const out = { master_sha256: fileSha(mp), master_source_sha256: null };
  const src = cfg.cv.master_source;
  if (src) {
    const sp = resolve(configDir, src);
    if (existsSync(sp)) out.master_source_sha256 = fileSha(sp);
  }
  return out;
}

/**
 * The gate before printing (html-to-pdf.mjs): config, rules, visible text of the HTML → {hits,
 * entries, stamp (without the PDF fields)}. Throws on a config error (the caller exits 2).
 */
export function checkBuild({ configPath, htmlPath, jobId = null, now = new Date() }) {
  const { cfg, configDir } = loadConfig(configPath);
  const c = compileForbid(cfg.cv?.rules);
  if (c.errors.length) throw new Error(`cv.rules cannot be checked:\n  ${c.errors.join('\n  ')}`);
  const html = readFileSync(htmlPath);
  const hits = findHits(visibleText(html.toString('utf8')), c.entries);
  const shas = masterShas(cfg, configDir);
  const at = now.toISOString();
  const stamp = {
    format: STAMP_FORMAT, plugin_version: pluginVersion(), base: BASE,
    job_id: jobId === null || jobId === undefined ? null : String(jobId),
    cv_dir: basename(dirname(resolve(htmlPath))), built_at: at,
    master_sha256: shas.master_sha256,
    ...(shas.master_source_sha256 ? { master_source_sha256: shas.master_source_sha256 } : {}),
    rules_sha256: rulesSha(cfg), html_sha256: sha256(html), pdf_sha256: null, pdf_name: null,
    check: { passed: hits.length === 0, at, hits: [] }, sent_at: null,
  };
  return { cfg, configDir, entries: c.entries, hits, stamp, names: neutralNames(cfg.candidate?.name) };
}

/** Finish the stamp once the PDF exists and write it next to the PDF; returns the stamp path. */
export function finishStamp(stamp, pdfPath) {
  const path = join(dirname(resolve(pdfPath)), STAMP_NAME);
  writeStamp(path, { ...stamp, pdf_sha256: fileSha(pdfPath), pdf_name: basename(pdfPath) });
  return path;
}

/**
 * The upload decision from facts gathered by the caller (pure):
 *   {stamp, pdfSha, pdfName, jobId, masterSha, masterSourceSha, rulesSha, hits, title, expected}
 *   title: the PDF Title (string) or undefined when pdfinfo is missing; expected: neutralNames().
 * → {code, problems: [{code, message}], notes: []}
 */
export function checkUpload(f) {
  const problems = [];
  const notes = [];
  const add = (code, message) => problems.push({ code, message });
  const s = f.stamp;
  if (!s) {
    add(4, `no ${STAMP_NAME} for this file — it was not built through the gate (html-to-pdf.mjs --config <crek.config.json> --job <id>); build the CV anew`);
  } else {
    if (s.pdf_sha256 !== f.pdfSha) add(4, 'this is not the PDF that was checked (its SHA-256 differs from the stamp) — upload the file html-to-pdf built, or rebuild');
    if (s.job_id === null || s.job_id === undefined) add(4, 'the stamp names no job (built without --job) — rebuild with --job <id>');
    else if (String(s.job_id) !== String(f.jobId)) add(4, `the stamp is for job ${s.job_id}, not ${f.jobId} — a CV is never reused for another posting; build a new one`);
    if (s.sent_at) add(4, `this CV was already sent (${s.sent_at}) — an old PDF is never sent again; build a new one in a new directory (e.g. ${s.cv_dir ?? '<dir>'}b)`);
    if (s.master_sha256 !== f.masterSha) add(3, 'the master CV changed since this CV was built — rebuild it from the current master CV');
    else if (s.master_source_sha256 && f.masterSourceSha && s.master_source_sha256 !== f.masterSourceSha) {
      add(3, 'the master CV source document changed since this CV was built — export it (crek-cv-master.mjs export), run crek:profile, rebuild');
    }
    if (s.rules_sha256 !== f.rulesSha) add(3, 'rules changed — run the check again (--recheck) or rebuild');
    if (s.check && s.check.passed === false) add(1, 'the stamp records a failed check');
  }
  for (const h of f.hits ?? []) add(1, `forbidden phrase ${JSON.stringify(h.match)} (rule ${h.rule_index}: ${h.rule}) — ${h.context}`);
  if (f.pdfName !== f.expected.file) add(4, `the file is named ${f.pdfName}; upload it as ${f.expected.file} (the employer sees the name — nothing tailored in it)`);
  if (f.title === undefined) notes.push('pdfinfo is not installed — the PDF Title was not checked');
  else if (!f.expected.titles.includes(normalizeText(f.title))) {
    add(4, `the PDF Title is ${JSON.stringify(f.title)}, expected ${JSON.stringify(f.expected.titles[0])} — fix the <title> in build_cv.py and rebuild`);
  }
  const code = [4, 3, 1].find((c) => problems.some((p) => p.code === c)) ?? 0;
  return { code, problems, notes };
}

// ---------------------------------------------------------------- PDF helpers

/** pdftotext → text, or null when pdftotext is not installed. Throws when it fails on the file. */
export function pdfText(pdfPath, bin = process.env.CREK_PDFTOTEXT || 'pdftotext') {
  const r = spawnSync(bin, ['-q', '-enc', 'UTF-8', pdfPath, '-'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error?.code === 'ENOENT') return null;
  if (r.error || r.status !== 0) throw new Error(`pdftotext could not read ${pdfPath}${r.stderr ? `: ${r.stderr.trim()}` : ''}`);
  return r.stdout;
}

/** PDF Title via pdfinfo → string ('' when none), or undefined when pdfinfo is not installed. */
export function pdfTitle(pdfPath, bin = process.env.CREK_PDFINFO || 'pdfinfo') {
  const r = spawnSync(bin, ['-enc', 'UTF-8', pdfPath], { encoding: 'utf8' });
  if (r.error?.code === 'ENOENT') return undefined;
  if (r.error || r.status !== 0) throw new Error(`pdfinfo could not read ${pdfPath}${r.stderr ? `: ${r.stderr.trim()}` : ''}`);
  const m = r.stdout.match(/^Title:[ \t]*(.*)$/m);
  return m ? m[1].trim() : '';
}

/** The HTML in dir whose SHA-256 is sha, or null. */
function stampedHtml(dir, sha) {
  if (!sha || !existsSync(dir)) return null;
  for (const n of readdirSync(dir)) {
    if (!/\.html?$/i.test(n)) continue;
    const p = join(dir, n);
    try { if (fileSha(p) === sha) return p; } catch { /* unreadable: not it */ }
  }
  return null;
}

/** Find the stamp of a PDF: --stamp, next to it, or the cv.dir subdirectory whose stamp records its SHA. */
export function locateStamp({ pdfPath, pdfSha, stampPath, cfg, configDir }) {
  if (stampPath) return { path: resolve(stampPath), stamp: readStamp(resolve(stampPath)), how: '--stamp' };
  const next = join(dirname(resolve(pdfPath)), STAMP_NAME);
  if (existsSync(next)) return { path: next, stamp: readStamp(next), how: 'next to the file' };
  if (cfg?.cv?.dir) {
    const root = resolve(configDir, cfg.cv.dir);
    let names = [];
    try { names = readdirSync(root); } catch { /* no cv.dir */ }
    for (const n of names) {
      const p = join(root, n, STAMP_NAME);
      if (!existsSync(p)) continue;
      try {
        const s = readStamp(p);
        if (s?.pdf_sha256 === pdfSha) return { path: p, stamp: s, how: 'in cv.dir by SHA-256' };
      } catch { /* a broken stamp elsewhere is not this file's */ }
    }
  }
  return { path: null, stamp: null, how: null };
}

// ---------------------------------------------------------------- CLI

const USAGE = `usage:
  node crek-cv-check.mjs --config C --html <file> [--text] [--json]
  node crek-cv-check.mjs --config C --pdf <file> [--stamp S] [--text] [--json]
  node crek-cv-check.mjs --config C --pdf <file> --job ID --upload [--stamp S] [--recheck] [--json]
  node crek-cv-check.mjs --config C --mark-sent <pdf> --job ID [--stamp S] [--json]
  (--job general: a CV not built for one posting — html-to-pdf --job general; checked the same way)
  node crek-cv-check.mjs --config C --rules [--json]`;

class UsageError extends Error {}

function parseArgs(argv) {
  const o = { flags: new Set() };
  const valued = ['--config', '--html', '--pdf', '--job', '--stamp', '--mark-sent'];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (valued.includes(a)) {
      if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new UsageError(`${a} needs a value`);
      o[a.slice(2)] = argv[++i];
    } else if (['--upload', '--json', '--text', '--rules', '--recheck', '--help', '-h'].includes(a)) o.flags.add(a);
    else throw new UsageError(`unknown argument ${a}`);
  }
  return o;
}

function ruleList(cfg) {
  const rules = Array.isArray(cfg.cv?.rules) ? cfg.cv.rules : [];
  return rules.map((r, i) => ({
    index: i, rule: ruleText(r), forbid: obj(r) && Array.isArray(r.forbid) ? r.forbid : [], since: obj(r)?.since ?? null,
  })).filter((r) => r.rule && r.rule.trim());
}

function reminder(cfg) {
  const list = ruleList(cfg);
  const prose = list.filter((r) => !r.forbid.length).length;
  return list.length
    ? `LLM review: read the visible text (--text) against all ${list.length} rule(s) in cv.rules (--rules lists them); ${prose} of them have no forbid phrases and are checked by that review alone`
    : null;
}

function out(json, result, lines) {
  if (json) console.log(JSON.stringify(result, null, 2));
  else for (const l of lines) console.log(l);
  process.exitCode = result.code;
}

const hitLine = (h) => `  HIT      rule ${h.rule_index} (${h.pattern}): "${h.match}" — ${h.context}\n           rule: ${h.rule}`;

export function main(argv) {
  let o;
  try { o = parseArgs(argv); } catch (err) {
    console.error(`error: ${err.message}\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (o.flags.has('--help') || o.flags.has('-h')) { console.log(USAGE); return; }
  const json = o.flags.has('--json');
  const fail = (msg, code = 2) => {
    if (json) console.log(JSON.stringify({ ok: false, code, error: msg }, null, 2));
    else console.error(`error: ${msg}`);
    process.exitCode = code;
  };
  const modes = [o.html && '--html', o.pdf && '--pdf', o['mark-sent'] && '--mark-sent', o.flags.has('--rules') && '--rules'].filter(Boolean);
  if (modes.length !== 1) return fail(`give exactly one of --html, --pdf, --mark-sent, --rules${modes.length ? ` (got ${modes.join(', ')})` : ''}\n${USAGE}`);
  if (!o.config) return fail(`--config <crek.config.json> is required\n${USAGE}`);
  if ((o.flags.has('--upload') || o['mark-sent']) && !o.job) return fail(`${o['mark-sent'] ? '--mark-sent' : '--upload'} needs --job <id>`);
  if (o.flags.has('--upload') && !o.pdf) return fail('--upload goes with --pdf');
  if (o.flags.has('--recheck') && !o.flags.has('--upload')) return fail('--recheck goes with --pdf … --upload');

  let cfg, configDir;
  try { ({ cfg, configDir } = loadConfig(o.config)); } catch (err) { return fail(err.message); }

  if (o.flags.has('--rules')) {
    const list = ruleList(cfg);
    return out(json, { ok: true, code: 0, rules: list }, list.length
      ? [`cv.rules — ${list.length} rule(s); review the visible text of the CV against each:`,
        ...list.map((r) => `  ${String(r.index).padStart(2)}. ${r.rule}${r.forbid.length ? `\n      forbid: ${r.forbid.map((f) => (typeof f === 'string' ? JSON.stringify(f) : `/${f.regex}/${f.flags ?? ''}`)).join(', ')}` : ''}${r.since ? `  (since ${r.since})` : ''}`)]
      : ['cv.rules is empty — nothing to review against']);
  }

  const c = compileForbid(cfg.cv?.rules);
  if (c.errors.length) return fail(`cv.rules cannot be checked:\n  ${c.errors.join('\n  ')}`);

  if (o.html) {
    const p = resolve(o.html);
    let html;
    try { html = readFileSync(p, 'utf8'); } catch { return fail(`cannot read ${p}`); }
    const text = visibleText(html);
    const hits = findHits(text, c.entries);
    const rem = reminder(cfg);
    return out(json, { ok: !hits.length, code: hits.length ? 1 : 0, mode: 'html', file: p, patterns: c.entries.length, hits, ...(o.flags.has('--text') ? { text } : {}), review: rem }, [
      `crek-cv-check — ${p} (visible text of the HTML)`,
      ...(hits.length ? hits.map(hitLine) : [`  OK       no forbidden phrase (${c.entries.length} pattern(s))`]),
      ...(rem ? [`  note     ${rem}`] : []),
      ...(o.flags.has('--text') ? ['', '--- visible text ---', text] : []),
    ]);
  }

  // --pdf (check or upload) and --mark-sent
  const pdfPath = resolve(o.pdf ?? o['mark-sent']);
  let pdfSha;
  try { pdfSha = fileSha(pdfPath); } catch { return fail(`cannot read ${pdfPath}`); }
  let loc;
  try { loc = locateStamp({ pdfPath, pdfSha, stampPath: o.stamp, cfg, configDir }); } catch (err) { return fail(err.message); }

  if (o['mark-sent']) {
    const problems = [];
    if (!loc.stamp) problems.push(`no ${STAMP_NAME} for this file — nothing to mark (was it built through the gate?)`);
    else {
      if (loc.stamp.pdf_sha256 !== pdfSha) problems.push('this is not the PDF the stamp records (SHA-256 differs)');
      if (String(loc.stamp.job_id) !== String(o.job)) problems.push(`the stamp is for job ${loc.stamp.job_id}, not ${o.job}`);
    }
    if (problems.length) return out(json, { ok: false, code: 4, stamp: loc.path, problems }, problems.map((p) => `  REFUSED  ${p}`));
    if (loc.stamp.sent_at) {
      return out(json, { ok: true, code: 0, stamp: loc.path, sent_at: loc.stamp.sent_at, already: true },
        [`OK: already marked sent at ${loc.stamp.sent_at} (${loc.path})`]);
    }
    const sentAt = new Date().toISOString();
    try { writeStamp(loc.path, { ...loc.stamp, sent_at: sentAt }); } catch (err) { return fail(`cannot write ${loc.path}: ${err.message}`); }
    return out(json, { ok: true, code: 0, stamp: loc.path, sent_at: sentAt }, [`OK: marked sent at ${sentAt} (${loc.path}) — this PDF can never be uploaded again`]);
  }

  // The text of the PDF: pdftotext, else the stamped HTML.
  let text, textFrom;
  try {
    const t = pdfText(pdfPath);
    if (t !== null) { text = normalizeText(t); textFrom = 'pdftotext'; }
  } catch (err) { return fail(err.message); }
  if (text === undefined) {
    const h = loc.stamp ? stampedHtml(dirname(loc.path), loc.stamp.html_sha256) : null;
    if (h) { text = visibleText(readFileSync(h, 'utf8')); textFrom = `HTML ${basename(h)} (pdftotext not installed)`; } else {
      return out(json, { ok: false, code: 4, problems: [{ code: 4, message: 'cannot read the PDF text: pdftotext is not installed (poppler-utils) and no HTML next to the stamp matches its html_sha256' }] },
        ['  REFUSED  cannot read the PDF text: pdftotext is not installed (poppler-utils) and no HTML next to the stamp matches its html_sha256']);
    }
  }
  const hits = findHits(text, c.entries);
  const rem = reminder(cfg);

  if (!o.flags.has('--upload')) {
    const notes = [loc.stamp ? `stamp ${loc.path} (${loc.how}): job ${loc.stamp.job_id}, built ${loc.stamp.built_at}${loc.stamp.sent_at ? `, SENT ${loc.stamp.sent_at}` : ''}${loc.stamp.pdf_sha256 === pdfSha ? '' : ', for a different PDF'}` : `no ${STAMP_NAME} for this file — it cannot be uploaded`];
    if (rem) notes.push(rem);
    return out(json, { ok: !hits.length, code: hits.length ? 1 : 0, mode: 'pdf', file: pdfPath, text_from: textFrom, patterns: c.entries.length, hits, stamp: loc.path, notes, ...(o.flags.has('--text') ? { text } : {}) }, [
      `crek-cv-check — ${pdfPath} (text: ${textFrom})`,
      ...(hits.length ? hits.map(hitLine) : [`  OK       no forbidden phrase (${c.entries.length} pattern(s))`]),
      ...notes.map((n) => `  note     ${n}`),
      ...(o.flags.has('--text') ? ['', '--- text ---', text] : []),
    ]);
  }

  // --upload
  let shas, title;
  try { shas = masterShas(cfg, configDir); } catch (err) { return fail(err.message); }
  try { title = pdfTitle(pdfPath); } catch (err) { return fail(err.message); }
  const facts = {
    stamp: loc.stamp, pdfSha, pdfName: basename(pdfPath), jobId: o.job, masterSha: shas.master_sha256,
    masterSourceSha: shas.master_source_sha256, rulesSha: rulesSha(cfg), hits, title, expected: neutralNames(cfg.candidate?.name),
  };
  let r = checkUpload(facts);
  let rechecked = false;
  // --recheck: when the rules changed and nothing else is wrong with the stamp, the PDF text was just
  // checked against the current rules — no hits → the stamp records the new rules; hits → exit 1.
  const rulesChanged = (p) => p.code === 3 && p.message.startsWith('rules changed');
  if (o.flags.has('--recheck') && r.problems.some(rulesChanged)
      && r.problems.every((p) => rulesChanged(p) || (p.code === 1 && !p.message.startsWith('the stamp')))) {
    r = checkUpload({ ...facts, stamp: { ...loc.stamp, rules_sha256: facts.rulesSha } });
    if (!hits.length) {
      const at = new Date().toISOString();
      try { writeStamp(loc.path, { ...loc.stamp, rules_sha256: facts.rulesSha, check: { passed: true, at, hits: [] } }); } catch (err) { return fail(`cannot write ${loc.path}: ${err.message}`); }
      rechecked = true;
    }
  }
  return out(json, { ok: r.code === 0, code: r.code, mode: 'upload', file: pdfPath, job: String(o.job), stamp: loc.path, stamp_found: loc.how, text_from: textFrom, patterns: c.entries.length, hits, problems: r.problems, notes: r.notes, rechecked }, [
    `crek-cv-check --upload — ${pdfPath} for job ${o.job} (text: ${textFrom}${loc.path ? `; stamp ${loc.path}, ${loc.how}` : ''})`,
    ...(rechecked ? ['  note     rules changed since the build; the PDF passes the current rules — stamp updated'] : []),
    ...r.problems.map((p) => `  REFUSED  [${p.code}] ${p.message}`),
    ...r.notes.map((n) => `  note     ${n}`),
    r.code === 0 ? '  OK       this file may be uploaded; after the confirmation page run --mark-sent' : `  => do NOT upload (exit ${r.code})`,
  ]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (err) { console.error(`error: ${err.stack ?? err}`); process.exitCode = 2; }
}
