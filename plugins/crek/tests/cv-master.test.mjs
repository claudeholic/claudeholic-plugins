// SPDX-License-Identifier: GPL-3.0-only
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, chmodSync, existsSync, utimesSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { cvMasterProblems } from '../assets/crek-cv-master.mjs';

const SCRIPT = fileURLToPath(new URL('../assets/crek-cv-master.mjs', import.meta.url));
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
let dir;
let SOFFICE;
let CATDOC;
let PDFTOTEXT;
const LOG = () => join(dir, 'soffice.log');

const OLD = new Date('2026-01-01T10:00:00Z');
const NEW = new Date('2026-01-02T10:00:00Z');

function setup({ source = 'Jane_Doe_CV.docx', sourceTime = OLD, masterTime = NEW, extra = {} } = {}) {
  writeFileSync(join(dir, 'Jane_Doe_CV.pdf'), '%PDF-1.4 master');
  writeFileSync(join(dir, source), `editable CV text in ${source}`);
  utimesSync(join(dir, source), sourceTime, sourceTime);
  utimesSync(join(dir, 'Jane_Doe_CV.pdf'), masterTime, masterTime);
  const cfg = { version: 2, candidate: { name: 'Jane Doe' }, cv: { master: 'Jane_Doe_CV.pdf', master_source: source, master_sha256: sha(join(dir, 'Jane_Doe_CV.pdf')), ...extra } };
  const p = join(dir, 'crek.config.json');
  writeFileSync(p, JSON.stringify(cfg));
  return { cfg, path: p };
}
function run(args, env = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8', env: { ...process.env, CREK_SOFFICE: SOFFICE, CREK_CATDOC: CATDOC, CREK_PDFTOTEXT: PDFTOTEXT, FAKE_SOFFICE_LOG: LOG(), ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'crek-test-cvmaster-'));
  // A fake LibreOffice: --convert-to pdf|txt… --outdir D <src> → D/<stem>.<ext>, derived from the source.
  SOFFICE = join(dir, 'fake-soffice');
  writeFileSync(SOFFICE, `#!${process.execPath}
const fs = require('node:fs'); const path = require('node:path');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_SOFFICE_LOG, JSON.stringify(a) + '\\n');
if (process.env.FAKE_SOFFICE_FAIL) { console.error('fake failure'); process.exit(5); }
const to = a[a.indexOf('--convert-to') + 1].split(':')[0];
const out = a[a.indexOf('--outdir') + 1];
const src = a[a.length - 1];
fs.mkdirSync(out, { recursive: true });
const body = fs.readFileSync(src, 'utf8');
fs.writeFileSync(path.join(out, path.basename(src, path.extname(src)) + '.' + to), to === 'pdf' ? '%PDF-1.4 exported ' + body : 'TEXT ' + body);
`);
  CATDOC = join(dir, 'fake-catdoc');
  writeFileSync(CATDOC, `#!${process.execPath}\nprocess.stdout.write('CATDOC ' + require('node:fs').readFileSync(process.argv[process.argv.length - 1], 'utf8'));\n`);
  PDFTOTEXT = join(dir, 'fake-pdftotext');
  writeFileSync(PDFTOTEXT, `#!${process.execPath}\nprocess.stdout.write('PDFTEXT ' + require('node:fs').readFileSync(process.argv[process.argv.length - 2], 'utf8'));\n`);
  for (const f of [SOFFICE, CATDOC, PDFTOTEXT]) chmodSync(f, 0o755);
});
after(() => rmSync(dir, { recursive: true, force: true }));

test('cvMasterProblems: nothing when unset; missing source, same file and non-string are errors; newer source is a warning', () => {
  assert.deepEqual(cvMasterProblems({ cv: { master: 'x.pdf' } }, dir), { errors: [], warnings: [], notes: [] });
  assert.match(cvMasterProblems({ cv: { master: 'x.pdf', master_source: 'nope.docx' } }, dir).errors[0], /nope\.docx, which does not exist/);
  assert.match(cvMasterProblems({ cv: { master_source: 3 } }, dir).errors[0], /must be a path/);
  const { cfg } = setup({ sourceTime: NEW, masterTime: OLD });
  const p = cvMasterProblems(cfg, dir);
  assert.deepEqual(p.errors, []);
  assert.match(p.warnings[0], /Jane_Doe_CV\.docx .* is newer than cv\.master .* export it: node .*crek-cv-master\.mjs" export --config .* --write-master, then run crek:profile/);
  assert.deepEqual(cvMasterProblems(setup().cfg, dir).warnings, []);
  assert.match(cvMasterProblems({ cv: { master: 'Jane_Doe_CV.pdf', master_source: 'Jane_Doe_CV.pdf' } }, dir).errors[0], /same file as cv\.master/);
});

test('status: source newer than the PDF → exit 3 with the export command; up to date → 0', () => {
  setup({ sourceTime: NEW, masterTime: OLD });
  const r = run(['status', '--config', join(dir, 'crek.config.json')]);
  assert.equal(r.code, 3, r.out + r.err);
  assert.match(r.out, /TODO\s+source newer than the PDF → export:/);
  setup();
  const ok = run(['status', '--config', join(dir, 'crek.config.json'), '--json']);
  assert.equal(ok.code, 0, ok.out);
  const o = JSON.parse(ok.out);
  assert.equal(o.master.exists, true);
  assert.equal(o.source.sha256, sha(join(dir, 'Jane_Doe_CV.docx')));
  assert.deepEqual(o.todo, []);
  // the PDF changed since crek:profile
  writeFileSync(join(dir, 'Jane_Doe_CV.pdf'), '%PDF-1.4 changed');
  assert.match(run(['status', '--config', join(dir, 'crek.config.json')]).out, /run crek:profile/);
});

test('export: default goes next to the source, refusing to replace cv.master without --write-master', () => {
  const { path } = setup();
  const cfgBytes = readFileSync(path);
  // next to the source = Jane_Doe_CV.pdf = cv.master here
  const r = run(['export', '--config', path]);
  assert.equal(r.code, 2);
  assert.match(r.err, /is cv\.master — pass --write-master/);
  const out = join(dir, 'exported.pdf');
  const o = run(['export', '--config', path, '--out', out, '--json']);
  assert.equal(o.code, 0, o.out + o.err);
  const j = JSON.parse(o.out);
  assert.equal(j.sha256, sha(out));
  assert.equal(j.master, false);
  assert.match(readFileSync(out, 'utf8'), /^%PDF-1\.4 exported editable CV text/);
  const args = JSON.parse(readFileSync(LOG(), 'utf8').trim().split('\n').pop());
  assert.ok(args.includes('--headless'));
  assert.ok(args.some((a) => a.startsWith('-env:UserInstallation=file://')));

  const masterBefore = readFileSync(join(dir, 'Jane_Doe_CV.pdf'));
  const w = run(['export', '--config', path, '--write-master']);
  assert.equal(w.code, 0, w.err);
  // the PDF before is kept, 0600, under tmp/crek-backups next to the config
  const saved = /the PDF before: (\S+)/.exec(w.out)?.[1];
  assert.ok(saved && saved.includes(join('tmp', 'crek-backups')), w.out);
  assert.deepEqual(readFileSync(saved), masterBefore);
  assert.equal(statSync(saved).mode & 0o777, 0o600);
  assert.match(w.out, new RegExp(`sha256 ${sha(join(dir, 'Jane_Doe_CV.pdf'))}`));
  assert.match(w.out, /run crek:profile/);
  assert.deepEqual(readFileSync(path), cfgBytes, 'the config is never edited');
});

test('export: a failing LibreOffice exits 1 and leaves cv.master alone; no master_source is a usage error', () => {
  const { path } = setup();
  const before = readFileSync(join(dir, 'Jane_Doe_CV.pdf'));
  const r = run(['export', '--config', path, '--write-master'], { FAKE_SOFFICE_FAIL: '1' });
  assert.equal(r.code, 1);
  assert.match(r.err, /exited with 5/);
  assert.deepEqual(readFileSync(join(dir, 'Jane_Doe_CV.pdf')), before);
  writeFileSync(path, JSON.stringify({ cv: { master: 'Jane_Doe_CV.pdf' } }));
  assert.equal(run(['export', '--config', path]).code, 2);
  assert.equal(run(['bogus', '--config', path]).code, 2);
});

test('text: from the source via soffice, catdoc for .doc without soffice, pdftotext with --from pdf', () => {
  const { path } = setup();
  const s = run(['text', '--config', path]);
  assert.equal(s.code, 0, s.err);
  assert.match(s.out, /^TEXT editable CV text/);
  assert.match(s.err, /soffice --convert-to txt from .*Jane_Doe_CV\.docx/);
  const args = JSON.parse(readFileSync(LOG(), 'utf8').trim().split('\n').pop());
  assert.equal(args[args.indexOf('--convert-to') + 1], 'txt:Text (encoded):UTF8');

  const p = run(['text', '--config', path, '--from', 'pdf', '--json']);
  assert.equal(p.code, 0, p.out);
  const j = JSON.parse(p.out);
  assert.equal(j.method, 'pdftotext');
  assert.match(j.text, /^PDFTEXT %PDF-1\.4 master/);

  const doc = setup({ source: 'Jane_Doe_CV.doc' });
  const c = run(['text', '--config', doc.path, '--json'], { CREK_SOFFICE: join(dir, 'no-such-soffice') });
  assert.equal(c.code, 0, c.out);
  assert.equal(JSON.parse(c.out).method, 'catdoc');

  const nothing = run(['text', '--config', doc.path], { CREK_SOFFICE: join(dir, 'none'), CREK_CATDOC: join(dir, 'none'), CREK_PDFTOTEXT: join(dir, 'none') });
  assert.equal(nothing.code, 1);
  assert.match(nothing.err, /pdftotext is not installed/);
});

test('text: a source newer than the PDF is read, with a warning to export it', () => {
  const { path } = setup({ sourceTime: NEW, masterTime: OLD });
  const r = run(['text', '--config', path]);
  assert.equal(r.code, 0);
  assert.match(r.err, /warning: the source is newer than cv\.master — export it/);
  assert.equal(existsSync(join(dir, 'Jane_Doe_CV.txt')), false, 'nothing is written next to the source');
});
