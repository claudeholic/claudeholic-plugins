// SPDX-License-Identifier: GPL-3.0-only
// crek-score: the arithmetic of scoring.md — weighted coverage (core requirements count twice),
// a requirement with options takes its best one, one point per failed blocker, the level and the
// avoided role family, then the penalty phrases at the very end, never below 1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { coverage, scorePosting, penaltyHits, levelMinus, titleCheck, phraseRe, requirementState } from '../assets/crek-score.mjs';

const SCRIPT = fileURLToPath(new URL('../assets/crek-score.mjs', import.meta.url));
const CFG = {
  criteria: {
    penalty_phrases: [{ phrase: 'data annotation', penalty: 3 }, { phrase: 'RLHF', penalty: 3 }, { phrase: 'evaluate AI-generated code', penalty: 3 }],
    seniority: { enabled: false },
  },
};

test('weight 2 for core requirements, in the numerator and the denominator', () => {
  // 1 core covered (2/2), 1 plain missing (0/1): 2/3, not 1/2.
  const c = coverage([{ req: 'Kubernetes', state: 'covered', core: true }, { req: 'Go', state: 'missing' }]);
  assert.equal(c.weight, 3);
  assert.equal(Number(c.coverage.toFixed(3)), 0.667);
  // a core requirement missing pulls twice as hard
  const m = coverage([{ req: 'Go', state: 'missing', core: true }, { req: 'Linux', state: 'covered' }]);
  assert.equal(Number(m.coverage.toFixed(3)), 0.333);
  assert.equal(scorePosting({}, { mandatory: [{ req: 'Go', state: 'missing', core: true }, { req: 'Linux', state: 'covered' }] }).score, 3);
  assert.equal(scorePosting({}, { mandatory: [{ req: 'Go', state: 'partial', core: true }, { req: 'Linux', state: 'covered' }] }).score, 7);
});

test('a requirement with options is covered by any one of them, without a minus', () => {
  const r = { req: 'Terraform, CloudFormation or ARM', options: [{ name: 'Terraform', state: 'missing' }, { name: 'CloudFormation', state: 'covered' }, { name: 'ARM', state: 'missing' }] };
  assert.equal(requirementState(r), 'covered');
  const s = scorePosting({}, { mandatory: [r, { req: 'AWS', state: 'covered' }] });
  assert.equal(s.score, 10);
  assert.deepEqual(s.minuses, []);
  assert.throws(() => requirementState({ req: 'x', state: 'maybe' }), /covered, partial or missing/);
});

test('blockers, the level (only when enabled and stated) and an avoided family cost one point each', () => {
  const all = [{ req: 'a', state: 'covered' }];
  assert.equal(scorePosting({}, { mandatory: all, blockers_failed: ['min_rate', 'work_modes'] }).score, 8);
  const on = { criteria: { seniority: { enabled: true, target: ['mid', 'senior'] } } };
  assert.equal(levelMinus(on, 'junior'), 1);
  assert.equal(levelMinus(on, 'senior'), 0);
  assert.equal(levelMinus(on, null), 0, 'a title without a level costs nothing');
  assert.equal(levelMinus({ criteria: { seniority: { enabled: false, target: ['senior'] } } }, 'junior'), 0);
  assert.equal(scorePosting(on, { mandatory: all, level: 'junior' }).score, 9);
  assert.equal(scorePosting({}, { mandatory: all, avoided_family: 'pure frontend' }).score, 9);
});

test('penalty phrases: at the end, in title and text, case-insensitive, summed, never below 1, named in Cons', () => {
  const p = { title: 'Senior Engineer — RLHF', text: '**Data  Annotation** for models', mandatory: [{ req: 'Python', state: 'covered' }] };
  const hits = penaltyHits(CFG, p);
  assert.deepEqual(hits.map((h) => h.phrase).sort(), ['RLHF', 'data annotation']);
  const s = scorePosting(CFG, p);
  assert.equal(s.before_penalties, 10);
  assert.equal(s.penalty, 6);
  assert.equal(s.score, 4);
  assert.ok(s.minuses.some((m) => m.kind === 'penalty_phrase' && /RLHF/.test(m.what)));
  const low = scorePosting(CFG, { ...p, mandatory: [{ req: 'Python', state: 'missing' }, { req: 'Go', state: 'partial' }] });
  assert.equal(low.score, 1, 'never below 1');
  assert.equal(penaltyHits({ criteria: { penalty_phrases: [] } }, p).length, 0, 'empty list = off');
  assert.equal(penaltyHits(CFG, { title: 'RLHFX tooling' }).length, 0, 'only at word edges');
});

test('phrases: whitespace-insensitive, at word edges', () => {
  assert.ok(phraseRe('AI training').test('an ai   training role'));
  assert.equal(phraseRe('AI training').test('MAI trainings'), false);
});

test('title filter: off keeps everything; reject_any and require_any', () => {
  assert.equal(titleCheck({ criteria: { title_filter: { enabled: false, reject_any: ['Sales'] } } }, 'Sales Engineer').keep, true);
  const cfg = { criteria: { title_filter: { enabled: true, reject_any: ['sales'], require_any: ['engineer', 'devops'] } } };
  assert.equal(titleCheck(cfg, 'Sales Engineer').keep, false);
  assert.equal(titleCheck(cfg, 'Platform Engineer').keep, true);
  assert.equal(titleCheck(cfg, 'Office Manager').keep, false);
  assert.equal(titleCheck({}, 'Anything').keep, true);
});

test('CLI: text_file from crek-posting-text, --json; title-check', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crek-test-score-'));
  try {
    writeFileSync(join(dir, 'crek.config.json'), JSON.stringify(CFG));
    writeFileSync(join(dir, 'p.json'), JSON.stringify({ url: 'https://example.com/1', text: 'You will do data annotation.' }));
    const input = JSON.stringify([{ title: 'ML Ops', text_file: join(dir, 'p.json'), mandatory: [{ req: 'Python', state: 'covered', core: true }] }]);
    const r = spawnSync(process.execPath, [SCRIPT, '--config', join(dir, 'crek.config.json'), '--json'], { input, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout)[0].score, 7);
    const t = spawnSync(process.execPath, [SCRIPT, '--config', join(dir, 'crek.config.json'), 'title-check'], { input: '["DevOps Engineer"]', encoding: 'utf8' });
    assert.match(t.stdout, /^keep \| DevOps Engineer/);
    assert.equal(spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' }).status, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('missing data is a warning, never a quiet wrong score; one bad posting does not stop the others', () => {
  assert.equal(scorePosting(CFG, { title: 'x', mandatory: [] }).score, null);
  assert.match(scorePosting(CFG, { title: 'x', mandatory: [] }).warnings[0], /no mandatory requirements/);
  assert.match(scorePosting(CFG, { title: 'x', mandatory: [{ req: 'a', state: 'covered' }] }).warnings.join(), /title only/);
  const on = { criteria: { seniority: { enabled: true, target: ['senior'] } } };
  assert.match(scorePosting(on, { level: 'regular', mandatory: [{ req: 'a', state: 'covered' }] }).warnings.join(), /"regular" is not one of/);
  const dir = mkdtempSync(join(tmpdir(), 'crek-test-score2-'));
  try {
    writeFileSync(join(dir, 'crek.config.json'), JSON.stringify(CFG));
    const input = JSON.stringify([
      { title: 'Gone', text_file: join(dir, 'no-such.json'), mandatory: [{ req: 'a', state: 'covered' }] },
      { title: 'Bad', mandatory: [{ req: 'a', state: 'maybe' }] },
      { title: 'Fine', text: 'plain work', mandatory: [{ req: 'a', state: 'covered' }] },
    ]);
    const r = spawnSync(process.execPath, [SCRIPT, '--config', join(dir, 'crek.config.json'), '--json'], { input, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out[0].score, 10);
    assert.match(out[0].warnings.join(), /cannot be read/);
    assert.equal(out[1].score, null);
    assert.equal(out[2].score, 10);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('states in any case; a penalty phrase in a heuristic copy is flagged', () => {
  assert.equal(requirementState({ req: 'a', state: 'Covered' }), 'covered');
  assert.equal(requirementState({ req: 'a', options: [{ name: 'x', state: ' PARTIAL ' }] }), 'partial');
  const s = scorePosting(CFG, { title: 'x', text: 'we do RLHF', _method: 'heuristic', mandatory: [{ req: 'a', state: 'covered' }] });
  assert.match(s.warnings.join(), /method: heuristic/);
});
