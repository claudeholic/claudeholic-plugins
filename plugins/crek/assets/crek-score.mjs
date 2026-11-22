#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
/**
 * crek-score — the arithmetic of a match score (skills/apply/references/scoring.md), the same for
 * every agent and every run. The judgement stays with the reader: which requirements a posting
 * has, which of them are its core, whether each is covered, partial or missing. This script only
 * turns that into the number, with the config's options applied:
 *
 *   echo '[{"title": "...", "text_file": "tmp/crek-postings/ab12….json",
 *           "mandatory": [{"req": "Kubernetes", "state": "covered", "core": true},
 *                         {"req": "Terraform, CloudFormation or ARM",
 *                          "options": [{"name": "Terraform", "state": "missing"},
 *                                      {"name": "CloudFormation", "state": "covered"}]},
 *                         {"req": "Go", "state": "missing"}],
 *           "blockers_failed": ["min_rate: top of range 120 < 150 PLN/h"],
 *           "level": "senior", "avoided_family": null}]' \
 *     | node crek-score.mjs --config crek.config.json
 *
 *   echo '["Senior DevOps Engineer", "Data Annotation Specialist"]' \
 *     | node crek-score.mjs --config crek.config.json title-check
 *
 * The score (scoring.md, Steps 4 and 6):
 *   coverage = Σ weight × value / Σ weight over the mandatory requirements — value 1 covered,
 *              0.5 partial, 0 missing; weight 2 for a core requirement (what the job is about), 1
 *              otherwise, in the numerator and the denominator alike;
 *              a requirement with options ("Terraform, CloudFormation or ARM") takes its best option;
 *   score    = round(coverage × 10) − 1 per failed blocker − 1 for a level outside
 *              criteria.seniority.target (when enabled and the posting states a level)
 *              − 1 for a role family in criteria.soft.role_families.avoid, clamped to 1–10;
 *   then, at the very end, criteria.penalty_phrases found in the title or the text (case-insensitive,
 *              at word edges): their penalties add up, and the score never goes below 1.
 *
 * title-check (job-scan step 4) applies criteria.title_filter: require_any / reject_any phrases.
 * Role families of role_families.avoid are judged by reading (include_avoid_families), not here.
 *
 * Output: one line per posting (or --json) with the score and the minuses for Cons. Exit 0;
 * 2 — usage or input error. Reads only the config and the given files.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toPlain } from './crek-posting-format.mjs';

export const LEVELS = ['intern', 'junior', 'mid', 'senior', 'lead', 'principal', 'head'];
const VALUE = { covered: 1, partial: 0.5, missing: 0 };

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A literal phrase as a regular expression: case-insensitive, any whitespace, at word edges. */
export function phraseRe(phrase) {
  const p = String(phrase ?? '').trim();
  if (!p) return null;
  const body = p.split(/\s+/).map(escapeRe).join('\\s+');
  const start = /^[\p{L}\p{N}]/u.test(p) ? '(?<![\\p{L}\\p{N}])' : '';
  const end = /[\p{L}\p{N}]$/u.test(p) ? '(?![\\p{L}\\p{N}])' : '';
  return new RegExp(`${start}${body}${end}`, 'iu');
}

/** The state of one requirement: its own, or the best of its options. */
export function requirementState(r) {
  const norm = (x) => String(x ?? '').trim().toLowerCase();
  if (Array.isArray(r?.options) && r.options.length) {
    const states = r.options.map((o) => (typeof o === 'object' ? norm(o.state) : null)).filter((x) => x in VALUE);
    if (states.length) return states.reduce((best, x) => (VALUE[x] > VALUE[best] ? x : best));
  }
  const st = norm(r?.state);
  if (!(st in VALUE)) throw new Error(`requirement ${JSON.stringify(r?.req ?? r)}: state must be covered, partial or missing`);
  return st;
}

/** Weighted coverage: {coverage, covered, partial, missing, weight}. */
export function coverage(mandatory = []) {
  let num = 0;
  let den = 0;
  const out = { covered: [], partial: [], missing: [] };
  for (const r of mandatory) {
    const state = requirementState(r);
    const w = r.core ? 2 : 1;
    num += w * VALUE[state];
    den += w;
    out[state].push(r.req ?? '?');
  }
  return { coverage: den ? num / den : 0, weight: den, ...out };
}

/** criteria.penalty_phrases found in the title or the text: [{phrase, penalty, note?}]. */
export function penaltyHits(cfg, { title = '', text = '' } = {}) {
  const list = Array.isArray(cfg?.criteria?.penalty_phrases) ? cfg.criteria.penalty_phrases : [];
  const hay = `${title}\n${toPlain(text)}`;
  return list.filter((p) => p && Number.isInteger(p.penalty) && p.penalty > 0 && phraseRe(p.phrase)?.test(hay))
    .map((p) => ({ phrase: p.phrase, penalty: p.penalty, ...(p.note ? { note: p.note } : {}) }));
}

/** The level minus: 1 when criteria.seniority is enabled, the posting states a level and it is not a target one. */
export function levelMinus(cfg, level) {
  const s = cfg?.criteria?.seniority;
  if (!s?.enabled || !level) return 0;
  const lv = String(level).toLowerCase().trim();
  if (!LEVELS.includes(lv)) return 0;
  return Array.isArray(s.target) && s.target.length && !s.target.includes(lv) ? 1 : 0;
}

/** The whole score of one analysed posting. Never silently wrong: what is missing is a warning. */
export function scorePosting(cfg, p) {
  const warnings = [...(p._warnings ?? [])];
  if (!Array.isArray(p.mandatory) || !p.mandatory.length) {
    return { title: p.title ?? null, url: p.url ?? null, score: null, warnings: [...warnings,
      'no mandatory requirements given — nothing to score (list them, scoring.md Step 2)'], minuses: [] };
  }
  if (!String(p.text ?? '').trim() && Array.isArray(cfg?.criteria?.penalty_phrases) && cfg.criteria.penalty_phrases.length) {
    warnings.push('no text (text / text_file) — the penalty phrases were looked for in the title only');
  }
  if (cfg?.criteria?.seniority?.enabled && p.level && !LEVELS.includes(String(p.level).toLowerCase().trim())) {
    warnings.push(`level "${p.level}" is not one of ${LEVELS.join(', ')} — no level minus applied; give the nearest level`);
  }
  const cov = coverage(p.mandatory);
  const blockers = Array.isArray(p.blockers_failed) ? p.blockers_failed.filter(Boolean) : [];
  const minuses = blockers.map((b) => ({ kind: 'blocker', what: String(b), points: 1 }));
  const lvl = levelMinus(cfg, p.level);
  if (lvl) minuses.push({ kind: 'level', what: `level ${p.level} — not ${cfg.criteria.seniority.target.join(' / ')}`, points: 1 });
  if (p.avoided_family) minuses.push({ kind: 'avoided_family', what: `role family to avoid: ${p.avoided_family}`, points: 1 });
  const base = Math.round(cov.coverage * 10);
  const before = Math.min(10, Math.max(1, base - minuses.length));
  const hits = penaltyHits(cfg, { title: p.title, text: p.text });
  if (hits.length && p._method === 'heuristic') {
    warnings.push(`penalty phrase(s) ${hits.map((h) => `"${h.phrase}"`).join(', ')} found in a copy the heuristic chose (method: heuristic) — check that the phrase is in the posting itself, not in a block around it`);
  }
  const penalty = hits.reduce((s, h) => s + h.penalty, 0);
  for (const h of hits) minuses.push({ kind: 'penalty_phrase', what: `"${h.phrase}" −${h.penalty}`, points: h.penalty });
  const score = Math.max(1, before - penalty);
  return {
    title: p.title ?? null, url: p.url ?? null, score, base, before_penalties: before, penalty,
    coverage: Number(cov.coverage.toFixed(3)), weight: cov.weight,
    covered: cov.covered, partial: cov.partial, missing: cov.missing, minuses, warnings,
  };
}

/** criteria.title_filter on one title: {keep, reason}. Not set: on, without phrases (keeps every title here). */
export function titleCheck(cfg, title) {
  const tf = cfg?.criteria?.title_filter ?? {};
  if (tf.enabled === false) return { keep: true, reason: 'title filter off' };
  const t = String(title ?? '');
  const reject = (tf.reject_any ?? []).find((ph) => phraseRe(ph)?.test(t));
  if (reject) return { keep: false, reason: `title has "${reject}" (criteria.title_filter.reject_any)` };
  const req = tf.require_any ?? [];
  if (req.length && !req.some((ph) => phraseRe(ph)?.test(t))) {
    return { keep: false, reason: 'title has none of criteria.title_filter.require_any' };
  }
  return { keep: true, reason: tf.include_avoid_families === false ? 'passed' : 'passed — judge role_families.avoid by reading' };
}

// ---------------------------------------------------------------- CLI

function usage(msg) {
  if (msg) console.error(`error: ${msg}`);
  console.error(`usage: node crek-score.mjs --config crek.config.json [title-check] [--input FILE] [--json] < input.json

  (score)       input: [{title, url?, text? | text_file?, mandatory: [{req, state, core?, options?}],
                         blockers_failed?: [...], level?, avoided_family?}]
  title-check   input: ["title", ...] or [{title, url?}]
  --input FILE  read the input from FILE instead of stdin
  --json        machine-readable output`);
  process.exit(2);
}

/** The posting's text; a file that cannot be read is a warning on that posting, not the end of the run. */
function readText(p) {
  if (p.text) return { text: p.text, warnings: [] };
  if (!p.text_file) return { text: '', warnings: [] };
  let raw;
  try { raw = readFileSync(resolve(p.text_file), 'utf8'); } catch (err) {
    return { text: '', warnings: [`text_file ${p.text_file} cannot be read (${err.code ?? err.message}) — scored without the text`] };
  }
  if (/\.json$/i.test(p.text_file)) {
    try { const j = JSON.parse(raw); return { text: j.text ?? '', method: j.method ?? null, warnings: [] }; } catch { return { text: raw, warnings: [] }; }
  }
  return { text: raw, warnings: [] };
}

function main(argv) {
  const opt = { cmd: 'score' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') opt.config = argv[++i];
    else if (a === '--input') opt.input = argv[++i];
    else if (a === '--json') opt.json = true;
    else if (a === 'title-check' || a === 'score') opt.cmd = a;
    else if (a === '-h' || a === '--help') usage();
    else usage(`unknown argument ${a}`);
  }
  if (!opt.config) usage('--config is required');
  let cfg;
  let input;
  try { cfg = JSON.parse(readFileSync(resolve(opt.config), 'utf8')); } catch (err) { usage(`cannot read ${opt.config}: ${err.message}`); }
  try { input = JSON.parse(readFileSync(opt.input ? resolve(opt.input) : 0, 'utf8')); } catch (err) { usage(`input is not valid JSON: ${err.message}`); }
  if (!Array.isArray(input)) input = [input];
  if (opt.cmd === 'title-check') {
    const out = input.map((x) => ({ title: typeof x === 'string' ? x : x?.title, url: x?.url ?? null, ...titleCheck(cfg, typeof x === 'string' ? x : x?.title) }));
    if (opt.json) console.log(JSON.stringify(out, null, 1));
    else for (const r of out) console.log(`${r.keep ? 'keep' : 'drop'} | ${r.title}${r.url ? ` | ${r.url}` : ''} | ${r.reason}`);
    return;
  }
  let out;
  out = input.map((p) => {
    try {
      const { text, warnings, method } = readText(p);
      return scorePosting(cfg, { ...p, text, _warnings: warnings, _method: method ?? null });
    } catch (err) {
      return { title: p?.title ?? null, url: p?.url ?? null, score: null, minuses: [], warnings: [err.message] };
    }
  });
  if (opt.json) { console.log(JSON.stringify(out, null, 1)); return; }
  for (const r of out) {
    const minus = r.minuses.map((m) => m.what).join('; ');
    if (r.score == null) console.log(`— | ${r.title ?? r.url ?? '?'} | not scored`);
    else console.log(`${r.score} | ${r.title ?? r.url ?? '?'} | coverage ${Math.round(r.coverage * 100)}% (weight ${r.weight})${minus ? ` | minus: ${minus}` : ''}`);
    for (const w of r.warnings ?? []) console.log(`  warning: ${w}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
