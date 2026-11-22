// SPDX-License-Identifier: GPL-3.0-only
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, copyFileSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  visibleText, compileForbid, findHits, rulesSha, readStamp, writeStamp, checkUpload, cvRulesProblems,
  neutralNames, asciiFold, checkBuild, finishStamp, STAMP_NAME,
} from '../assets/crek-cv-check.mjs';

const SCRIPT = fileURLToPath(new URL('../assets/crek-cv-check.mjs', import.meta.url));
const HTML_TO_PDF = fileURLToPath(new URL('../assets/html-to-pdf.mjs', import.meta.url));
let dir;

const RULES = [
  'Only technologies actually used at work.',
  { rule: 'Never claim a team size you did not lead.', forbid: ['led a team of 50'], since: '2026-01-15' },
  { rule: 'No server counts for the cloud migration.', forbid: [{ regex: '\\b\\d+\\+?\\s+servers\\b', flags: 'i' }] },
];

const page = (body, extra = '') => `<!DOCTYPE html><html><head><title>Jane Doe - CV</title>
<style>.x::before { content: "led a team of 50"; }</style>${extra}</head><body>${body}</body></html>`;
const CLEAN = page('<h1>Example Engineer</h1><p class="name">Jane Doe</p><p>Ran a platform for Contoso.</p>');
const DIRTY = page('<p>At Contoso I <b>led</b> a team&nbsp;of\n   50 engineers.</p>');

function writeConfig(cfg, name = 'crek.config.json') {
  const p = join(dir, name);
  writeFileSync(p, JSON.stringify(cfg));
  return p;
}
const baseCfg = (extra = {}) => ({
  version: 2, candidate: { name: 'Jane Doe', email: 'jane@example.com' },
  cv: { master: 'master.pdf', dir: 'CV', rules: RULES, ...extra },
});
function run(args, env = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

// Fake poppler tools: the PDF "text" and "Title" come from the environment.
let FAKE_TEXT;
let FAKE_INFO;
const fakeEnv = (text, title = 'Jane Doe - CV') => ({ CREK_PDFTOTEXT: FAKE_TEXT, CREK_PDFINFO: FAKE_INFO, FAKE_PDF_TEXT: text, FAKE_PDF_TITLE: title });

/** A built application directory: CV/Contoso_12 with HTML, PDF and stamp for job 12. */
function buildVariant(cfgPath, { name = 'Contoso_12', job = '12', html = CLEAN } = {}) {
  const vdir = join(dir, 'CV', name);
  mkdirSync(vdir, { recursive: true });
  const htmlPath = join(vdir, 'Jane_Doe_CV.html');
  writeFileSync(htmlPath, html);
  const g = checkBuild({ configPath: cfgPath, htmlPath, jobId: job });
  const pdfPath = join(vdir, 'Jane_Doe_CV.pdf');
  writeFileSync(pdfPath, `%PDF-1.4 fake ${name} ${Math.random()}`);
  finishStamp(g.stamp, pdfPath);
  return { vdir, htmlPath, pdfPath, stampPath: join(vdir, STAMP_NAME) };
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'crek-test-cvcheck-'));
  writeFileSync(join(dir, 'master.pdf'), '%PDF-1.4 master v1');
  FAKE_TEXT = join(dir, 'fake-pdftotext');
  FAKE_INFO = join(dir, 'fake-pdfinfo');
  writeFileSync(FAKE_TEXT, `#!${process.execPath}\nprocess.stdout.write(process.env.FAKE_PDF_TEXT ?? '');\n`);
  writeFileSync(FAKE_INFO, `#!${process.execPath}\nprocess.stdout.write('Producer: fake\\nTitle:          ' + (process.env.FAKE_PDF_TITLE ?? '') + '\\nPages: 2\\n');\n`);
  chmodSync(FAKE_TEXT, 0o755);
  chmodSync(FAKE_INFO, 0o755);
});
after(() => rmSync(dir, { recursive: true, force: true }));

// ---------------------------------------------------------------- pure functions

test('visibleText: body only, no script/style/head/comments, entities decoded, inline tags join, blocks separate', () => {
  const html = '<html><head><title>Terraform</title></head><body><!-- Terraform -->'
    + '<p>Terra<b>form</b> &amp; K&#56;s&#x21;</p><script>var x = "Terraform";</script><li>one</li><li>two</li>'
    + '<template>hidden</template></body></html>';
  assert.equal(visibleText(html), 'Terraform & K8s! one two');
  assert.equal(visibleText('<p>a&nbsp;b&shy;c &unknown; &mdash;</p>'), 'a bc &unknown; —');
});

test('compileForbid + findHits: a phrase is case- and whitespace-insensitive and matches at word edges', () => {
  const { entries, errors } = compileForbid([{ rule: 'r', forbid: ['Led a team of 50', 'Go'] }]);
  assert.deepEqual(errors, []);
  const t = visibleText(DIRTY);
  const hits = findHits(t, entries);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].match, 'led a team of 50');
  assert.match(hits[0].context, /Contoso I led a team of 50 engineers/);
  // word edges: "Go" is not found in "Google" or "ago", but is in "Go, Rust"
  assert.equal(findHits('Google ago Golang', entries).length, 0);
  assert.equal(findHits('Go, Rust', entries).length, 1);
  // "led a team of 50" is not in "led a team of 500"
  assert.equal(findHits('led a team of 500', entries).length, 0);
});

test('compileForbid: regex entries are accepted; bad items are errors', () => {
  const ok = compileForbid(RULES);
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.entries.length, 2);
  assert.equal(findHits('migrated 200+ servers and 3 servers', ok.entries).length, 2);
  const bad = compileForbid([
    42,
    { forbid: ['x'] },
    { rule: 'r', forbid: [''] },
    { rule: 'r', forbid: [{ regex: '(' }] },
    { rule: 'r', forbid: [{ regex: 'a*' }] },
    { rule: 'r', forbid: [{ regex: 'a', flags: 'g' }] },
    { rule: 'r', forbid: [{ regex: 'a', extra: 1 }] },
    { rule: 'r', since: '2026-02-30' },
    { rule: 'r', forbid: 'not an array' },
    { rule: 'r', bans: [] },
  ]);
  const all = bad.errors.join('\n');
  for (const re of [/\[0\] must be a string or an object/, /\[1\] needs "rule"/, /\[2\]\.forbid\[0\] is an empty phrase/,
    /\[3\]\.forbid\[0\]\.regex is not a valid regular expression/, /\[4\].*matches an empty string/, /\[5\].*flags/,
    /\[6\]\.forbid\[0\]\.extra is not a known field/, /\[7\]\.since/, /\[8\]\.forbid must be an array/, /\[9\]\.bans is not a known field/]) {
    assert.match(all, re);
  }
  assert.match(compileForbid('nope').errors[0], /must be an array/);
});

test('cvRulesProblems: errors, the no-forbid note, build_template and non-array warnings', () => {
  assert.deepEqual(cvRulesProblems({ cv: { rules: RULES } }), { errors: [], warnings: [], notes: [] });
  assert.match(cvRulesProblems({ cv: { rules: ['prose only'] } }).notes[0], /bans are checked by the LLM review only/);
  assert.match(cvRulesProblems({ cv: { rules: [{ rule: 'r', forbid: [{ regex: '[' }] }] } }).errors[0], /not a valid regular expression/);
  assert.match(cvRulesProblems({ cv: { build_template: 'x/build_cv.py' } }).warnings[0], /removed in 1\.13.*delete cv\.build_template/);
  assert.match(cvRulesProblems({ cv: { rules: 'x' } }).warnings[0], /cv\.rules is not an array/);
  assert.deepEqual(cvRulesProblems({}), { errors: [], warnings: [], notes: [] });
});

test('rulesSha changes with any change of cv.rules; no rules hash as []', () => {
  const a = rulesSha({ cv: { rules: RULES } });
  assert.equal(a, rulesSha({ cv: { rules: JSON.parse(JSON.stringify(RULES)) } }));
  assert.notEqual(a, rulesSha({ cv: { rules: [...RULES, 'one more'] } }));
  assert.equal(rulesSha({}), rulesSha({ cv: { rules: [] } }));
});

test('neutralNames folds Polish letters for the file name and accepts both Titles', () => {
  assert.equal(asciiFold('Łukasz Żółć Ślęczek'), 'Lukasz Zolc Sleczek');
  const n = neutralNames('Zażółć  Gęślą');
  assert.equal(n.file, 'Zazolc_Gesla_CV.pdf');
  assert.deepEqual(n.titles, ['Zażółć Gęślą - CV', 'Zazolc Gesla - CV']);
});

test('readStamp / writeStamp round-trip; a foreign JSON is refused', () => {
  const p = join(dir, 'stamp-rt.json');
  assert.equal(readStamp(p), null);
  writeStamp(p, { format: 1, job_id: '7' });
  assert.deepEqual(readStamp(p), { format: 1, job_id: '7' });
  writeFileSync(p, '{"hello": 1}');
  assert.throws(() => readStamp(p), /not a crek build stamp/);
});

test('checkUpload: every refusal, and the exit-code priority 4 > 3 > 1', () => {
  const stamp = { format: 1, job_id: '12', pdf_sha256: 'P', master_sha256: 'M', rules_sha256: 'R', sent_at: null, check: { passed: true }, cv_dir: 'Contoso_12' };
  const facts = { stamp, pdfSha: 'P', pdfName: 'Jane_Doe_CV.pdf', jobId: '12', masterSha: 'M', rulesSha: 'R', hits: [], title: 'Jane Doe - CV', expected: neutralNames('Jane Doe') };
  assert.deepEqual(checkUpload(facts), { code: 0, problems: [], notes: [] });
  assert.equal(checkUpload({ ...facts, jobId: 12 }).code, 0);
  assert.equal(checkUpload({ ...facts, stamp: null }).code, 4);
  assert.equal(checkUpload({ ...facts, pdfSha: 'X' }).code, 4);
  assert.match(checkUpload({ ...facts, jobId: '13' }).problems[0].message, /for job 12, not 13/);
  assert.match(checkUpload({ ...facts, stamp: { ...stamp, sent_at: '2026-01-01T00:00:00Z' } }).problems[0].message, /already sent.*Contoso_12b/);
  assert.equal(checkUpload({ ...facts, masterSha: 'M2' }).code, 3);
  assert.match(checkUpload({ ...facts, rulesSha: 'R2' }).problems[0].message, /^rules changed — run the check again/);
  assert.equal(checkUpload({ ...facts, stamp: { ...stamp, master_source_sha256: 'S' }, masterSourceSha: 'S2' }).code, 3);
  assert.equal(checkUpload({ ...facts, hits: [{ match: 'x', rule_index: 1, rule: 'r', context: 'x' }] }).code, 1);
  assert.equal(checkUpload({ ...facts, pdfName: 'Jane_Doe_CV_SRE.pdf' }).code, 4);
  assert.equal(checkUpload({ ...facts, title: '[60] Jane Doe - CV' }).code, 4);
  const noInfo = checkUpload({ ...facts, title: undefined });
  assert.equal(noInfo.code, 0);
  assert.match(noInfo.notes[0], /pdfinfo is not installed/);
  assert.equal(checkUpload({ ...facts, masterSha: 'M2', hits: [{ match: 'x', rule_index: 1, rule: 'r', context: 'x' }] }).code, 3);
  assert.equal(checkUpload({ ...facts, masterSha: 'M2', jobId: '1' }).code, 4);
});

// ---------------------------------------------------------------- CLI

test('CLI --html: a hit in the visible text exits 1 and is listed; the same phrase in CSS/comments does not count', () => {
  const cfg = writeConfig(baseCfg());
  const f = join(dir, 'dirty.html');
  writeFileSync(f, DIRTY);
  const r = run(['--config', cfg, '--html', f]);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /HIT\s+rule 1 \(led a team of 50\): "led a team of 50"/);
  assert.match(r.out, /rule: Never claim a team size/);
  const c = join(dir, 'clean.html');
  writeFileSync(c, page('<p>Ran a platform.</p><!-- led a team of 50 -->', '<script>"200 servers"</script>'));
  const j = run(['--config', cfg, '--html', c, '--json', '--text']);
  assert.equal(j.code, 0, j.out);
  const o = JSON.parse(j.out);
  assert.equal(o.ok, true);
  assert.equal(o.text, 'Ran a platform.');
  assert.match(o.review, /3 rule\(s\).*1 of them have no forbid/);
});

test('CLI --rules lists every rule with its phrases; usage and config errors exit 2', () => {
  const cfg = writeConfig(baseCfg());
  const r = run(['--config', cfg, '--rules']);
  assert.equal(r.code, 0);
  assert.match(r.out, /0\. Only technologies/);
  assert.match(r.out, /forbid: "led a team of 50"\s+\(since 2026-01-15\)/);
  assert.equal(run(['--html', 'x.html']).code, 2);
  assert.equal(run(['--config', cfg]).code, 2);
  assert.equal(run(['--config', cfg, '--pdf', 'x.pdf', '--upload']).code, 2);
  const bad = writeConfig(baseCfg({ rules: [{ rule: 'r', forbid: [{ regex: '(' }] }] }), 'bad.json');
  const b = run(['--config', bad, '--html', join(dir, 'dirty.html')]);
  assert.equal(b.code, 2);
  assert.match(b.err, /not a valid regular expression/);
});

test('CLI --upload: the stamped PDF passes for its job; wrong job, changed file, wrong name are refused (4)', () => {
  const cfg = writeConfig(baseCfg());
  const v = buildVariant(cfg);
  const stamp = readStamp(v.stampPath);
  assert.equal(stamp.base, 'plugin-template');
  assert.equal(stamp.job_id, '12');
  assert.equal(stamp.cv_dir, 'Contoso_12');
  assert.equal(stamp.pdf_name, 'Jane_Doe_CV.pdf');
  assert.equal(stamp.sent_at, null);
  assert.equal(stamp.check.passed, true);
  assert.match(stamp.plugin_version, /^\d+\.\d+\.\d+/);
  const env = fakeEnv('Jane Doe Example Engineer Ran a platform for Contoso.');
  const ok = run(['--config', cfg, '--pdf', v.pdfPath, '--job', '12', '--upload'], env);
  assert.equal(ok.code, 0, ok.out + ok.err);
  assert.match(ok.out, /may be uploaded/);

  const wrongJob = run(['--config', cfg, '--pdf', v.pdfPath, '--job', '13', '--upload', '--json'], env);
  assert.equal(wrongJob.code, 4);
  assert.match(JSON.parse(wrongJob.out).problems[0].message, /for job 12, not 13/);

  // A copy in the workspace under the neutral name: its stamp is found in cv.dir by SHA-256.
  const ws = join(dir, 'workspace', 'crek-upload');
  mkdirSync(ws, { recursive: true });
  copyFileSync(v.pdfPath, join(ws, 'Jane_Doe_CV.pdf'));
  const copy = run(['--config', cfg, '--pdf', join(ws, 'Jane_Doe_CV.pdf'), '--job', '12', '--upload', '--json'], env);
  assert.equal(copy.code, 0, copy.out);
  assert.equal(JSON.parse(copy.out).stamp_found, 'in cv.dir by SHA-256');

  // A tailored file name.
  copyFileSync(v.pdfPath, join(ws, 'Jane_Doe_CV_SRE.pdf'));
  assert.equal(run(['--config', cfg, '--pdf', join(ws, 'Jane_Doe_CV_SRE.pdf'), '--job', '12', '--upload'], env).code, 4);

  // An old PDF that only looks right (no stamp anywhere).
  writeFileSync(join(ws, 'Jane_Doe_CV.pdf'), '%PDF-1.4 something old');
  const old = run(['--config', cfg, '--pdf', join(ws, 'Jane_Doe_CV.pdf'), '--job', '12', '--upload'], env);
  assert.equal(old.code, 4);
  assert.match(old.out, /no crek-build\.json/);

  // The file next to its stamp was changed after the build.
  writeFileSync(v.pdfPath, '%PDF-1.4 edited');
  const edited = run(['--config', cfg, '--pdf', v.pdfPath, '--job', '12', '--upload'], env);
  assert.equal(edited.code, 4);
  assert.match(edited.out, /not the PDF that was checked/);

  // A Title with the tab prefix.
  const v2 = buildVariant(cfg, { name: 'Contoso_14', job: '14' });
  assert.equal(run(['--config', cfg, '--pdf', v2.pdfPath, '--job', '14', '--upload'], fakeEnv('clean', '[3] Jane Doe - CV')).code, 4);
});

test('CLI --upload: a forbidden phrase in the PDF text exits 1', () => {
  const cfg = writeConfig(baseCfg());
  const v = buildVariant(cfg, { name: 'Contoso_20', job: '20' });
  const r = run(['--config', cfg, '--pdf', v.pdfPath, '--job', '20', '--upload'], fakeEnv('We moved 300\nservers to the cloud.'));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /forbidden phrase "300 servers"/);
});

test('CLI --upload: a changed master CV or source document exits 3; changed rules exit 3 until --recheck', () => {
  const cfgPath = writeConfig(baseCfg({ master_source: 'master.docx' }));
  writeFileSync(join(dir, 'master.docx'), 'docx v1');
  const v = buildVariant(cfgPath, { name: 'Contoso_30', job: '30' });
  assert.ok(readStamp(v.stampPath).master_source_sha256);
  const env = fakeEnv('clean text');
  const args = ['--config', cfgPath, '--pdf', v.pdfPath, '--job', '30', '--upload'];
  assert.equal(run(args, env).code, 0);

  writeFileSync(join(dir, 'master.docx'), 'docx v2');
  const src = run(args, env);
  assert.equal(src.code, 3);
  assert.match(src.out, /source document changed/);
  writeFileSync(join(dir, 'master.docx'), 'docx v1');

  writeFileSync(join(dir, 'master.pdf'), '%PDF-1.4 master v2');
  const m = run(args, env);
  assert.equal(m.code, 3);
  assert.match(m.out, /master CV changed.*rebuild/);
  writeFileSync(join(dir, 'master.pdf'), '%PDF-1.4 master v1');
  assert.equal(run(args, env).code, 0);

  // New rules: stale until re-checked; a re-check against a hit does not restamp.
  writeConfig(baseCfg({ master_source: 'master.docx', rules: [...RULES, { rule: 'No Fabrikam.', forbid: ['Fabrikam'] }] }));
  const r = run(args, env);
  assert.equal(r.code, 3);
  assert.match(r.out, /rules changed — run the check again/);
  const hit = run([...args, '--recheck'], fakeEnv('worked with Fabrikam'));
  assert.equal(hit.code, 1);
  assert.equal(run(args, env).code, 3);
  const re = run([...args, '--recheck'], env);
  assert.equal(re.code, 0, re.out);
  assert.match(re.out, /stamp updated/);
  assert.equal(run(args, env).code, 0);
  writeConfig(baseCfg());
});

test('CLI --mark-sent: records sent_at once; a sent CV is refused for upload (4)', () => {
  const cfg = writeConfig(baseCfg());
  const v = buildVariant(cfg, { name: 'Contoso_40', job: '40' });
  const env = fakeEnv('clean');
  assert.equal(run(['--config', cfg, '--mark-sent', v.pdfPath, '--job', '41'], env).code, 4);
  assert.equal(readStamp(v.stampPath).sent_at, null);
  const m = run(['--config', cfg, '--mark-sent', v.pdfPath, '--job', '40', '--json'], env);
  assert.equal(m.code, 0, m.out);
  const sentAt = readStamp(v.stampPath).sent_at;
  assert.match(sentAt, /^\d{4}-\d{2}-\d{2}T/);
  const again = run(['--config', cfg, '--mark-sent', v.pdfPath, '--job', '40'], env);
  assert.equal(again.code, 0);
  assert.match(again.out, /already marked sent/);
  assert.equal(readStamp(v.stampPath).sent_at, sentAt);
  const up = run(['--config', cfg, '--pdf', v.pdfPath, '--job', '40', '--upload'], env);
  assert.equal(up.code, 4);
  assert.match(up.out, /already sent .*never sent again/);
});

test('CLI --pdf without pdftotext: the HTML the stamp names is checked; without pdfinfo the Title check is skipped', () => {
  const cfg = writeConfig(baseCfg());
  const v = buildVariant(cfg, { name: 'Contoso_50', job: '50' });
  const env = { CREK_PDFTOTEXT: join(dir, 'no-such-pdftotext'), CREK_PDFINFO: join(dir, 'no-such-pdfinfo') };
  const r = run(['--config', cfg, '--pdf', v.pdfPath, '--job', '50', '--upload', '--json'], env);
  assert.equal(r.code, 0, r.out);
  const o = JSON.parse(r.out);
  assert.match(o.text_from, /HTML Jane_Doe_CV\.html \(pdftotext not installed\)/);
  assert.match(o.notes[0], /pdfinfo is not installed/);
  // The HTML changed after the build: nothing vouches for the PDF text any more.
  writeFileSync(v.htmlPath, DIRTY);
  assert.equal(run(['--config', cfg, '--pdf', v.pdfPath, '--job', '50', '--upload'], env).code, 4);
});

// ---------------------------------------------------------------- html-to-pdf gate (no browser)

function htmlToPdf(args) {
  return spawnSync(process.execPath, [HTML_TO_PDF, ...args], { encoding: 'utf8', timeout: 20000 });
}

test('html-to-pdf --config: a forbidden phrase stops it before any browser connection — exit 1, hits listed, no PDF', () => {
  const cfg = writeConfig(baseCfg());
  const vdir = join(dir, 'CV', 'Contoso_60');
  mkdirSync(vdir, { recursive: true });
  const html = join(vdir, 'Jane_Doe_CV.html');
  writeFileSync(html, DIRTY);
  // Port 1: nothing listens there — reaching the browser step would fail with a connection error.
  const r = htmlToPdf([html, '--config', cfg, '--job', '60', '--port', '1']);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /REFUSED: 1 forbidden phrase/);
  assert.match(r.stderr, /HIT\s+rule 1 \(led a team of 50\)/);
  assert.doesNotMatch(r.stderr, /debugging port/);
  assert.equal(existsSync(join(vdir, 'Jane_Doe_CV.pdf')), false);
  assert.equal(existsSync(join(vdir, STAMP_NAME)), false);
});

test('html-to-pdf --config: a clean CV passes the gate (then fails only for want of a browser); config errors exit 2', () => {
  const cfg = writeConfig(baseCfg());
  const vdir = join(dir, 'CV', 'Contoso_61');
  mkdirSync(vdir, { recursive: true });
  const html = join(vdir, 'Jane_Doe_CV.html');
  writeFileSync(html, CLEAN);
  const r = htmlToPdf([html, '--config', cfg, '--job', '61', '--port', '1']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no Chrome debugging port responded on 1/);
  assert.doesNotMatch(r.stderr, /REFUSED/);
  const bad = writeConfig(baseCfg({ rules: [{ rule: 'r', forbid: [''] }] }), 'bad2.json');
  const b = htmlToPdf([html, '--config', bad, '--job', '61', '--port', '1']);
  assert.equal(b.status, 2);
  assert.match(b.stderr, /empty phrase/);
  const noMaster = writeConfig({ ...baseCfg(), cv: { rules: RULES } }, 'nomaster.json');
  assert.equal(htmlToPdf([html, '--config', noMaster, '--job', '61', '--port', '1']).status, 2);
  assert.equal(htmlToPdf([html, '--job', '61']).status, 2);
});

test('html-to-pdf without --config warns that the CV is unchecked and unstamped', () => {
  const html = join(dir, 'CV', 'Contoso_61', 'Jane_Doe_CV.html');
  const r = htmlToPdf([html, '--port', '1']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /warning: no --config — this CV was NOT checked/);
});

test('html-to-pdf never prints over a CV that was sent (exit 4)', () => {
  const cfg = writeConfig(baseCfg());
  const v = buildVariant(cfg, { name: 'Contoso_70', job: '70' });
  writeStamp(v.stampPath, { ...readStamp(v.stampPath), sent_at: '2026-01-02T03:04:05.000Z' });
  const before = readFileSync(v.pdfPath);
  const r = htmlToPdf([v.htmlPath, '--config', cfg, '--job', '70', '--port', '1']);
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /was sent \(2026-01-02.*archive/);
  assert.deepEqual(readFileSync(v.pdfPath), before);
});

test('a general CV (not for one posting): built with --job general, uploaded and marked sent the same way, never for a posting', () => {
  const cfg = writeConfig(baseCfg());
  const v = buildVariant(cfg, { name: 'General_20261121', job: 'general' });
  assert.equal(readStamp(v.stampPath).job_id, 'general');
  const env = fakeEnv('Jane Doe Example Engineer Ran a platform for Contoso.');
  assert.equal(run(['--config', cfg, '--pdf', v.pdfPath, '--job', 'general', '--upload'], env).code, 0);
  assert.equal(run(['--config', cfg, '--pdf', v.pdfPath, '--job', '12', '--upload'], env).code, 4, 'a general CV is not a posting\'s CV');
  assert.equal(run(['--config', cfg, '--mark-sent', v.pdfPath, '--job', 'general'], env).code, 0);
  assert.equal(run(['--config', cfg, '--pdf', v.pdfPath, '--job', 'general', '--upload'], env).code, 4, 'sent once: built anew next time');
  // html-to-pdf takes --job general; anything else that is not a row id is a usage error
  const html = join(dir, 'CV', 'General_20261121', 'Jane_Doe_CV.html');
  const r = spawnSync(process.execPath, [HTML_TO_PDF, html, '--config', cfg, '--job', 'general', '--port', '1'], { encoding: 'utf8', timeout: 20000 });
  assert.doesNotMatch(r.stderr, /--config goes with --job/);
  const bad = spawnSync(process.execPath, [HTML_TO_PDF, html, '--config', cfg, '--job', 'misc'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(bad.status, 2);
});

test('html-to-pdf without chrome-shared: browser.pdf_command prints headless through the same gate and gets the same stamp', () => {
  const fake = join(dir, 'fake-chrome');
  writeFileSync(fake, `#!${process.execPath}\nconst a = process.argv.find((x) => x.startsWith('--print-to-pdf='));\nrequire('fs').writeFileSync(a.slice(15), '%PDF-1.4 headless');\n`);
  chmodSync(fake, 0o755);
  const cfg = writeConfig({ ...baseCfg(), browser: { pdf_command: fake } }, 'pdfcmd.json');
  const vdir = join(dir, 'CV', 'Contoso_171');
  mkdirSync(vdir, { recursive: true });
  const html = join(vdir, 'Jane_Doe_CV.html');
  writeFileSync(html, CLEAN);
  const r = spawnSync(process.execPath, [HTML_TO_PDF, html, '--config', cfg, '--job', '171', '--port', '1'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /via browser\.pdf_command/);
  const stamp = readStamp(join(vdir, STAMP_NAME));
  assert.equal(stamp.job_id, '171');
  assert.equal(stamp.check.passed, true);
  // a banned phrase stops the fallback too
  writeFileSync(html, DIRTY);
  const d = spawnSync(process.execPath, [HTML_TO_PDF, html, join(vdir, 'other.pdf'), '--config', cfg, '--job', '171', '--port', '1'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(d.status, 1);
  assert.equal(existsSync(join(vdir, 'other.pdf')), false);
});

test('a phrase finds its hyphenated and non-breaking-hyphen forms', async () => {
  const { phraseRegex: re, normalizeText: norm } = await import('../assets/crek-cv-check.mjs');
  assert.ok(re('agent workflows').test('Built Agent-workflows for the team'));
  assert.ok(re('AI-assisted').test(norm('AI\u2011assisted code review')));
  assert.ok(re('AI-assisted').test('AI assisted code review'));
  assert.equal(re('team of 50').test('a team of 500'), false);
});
