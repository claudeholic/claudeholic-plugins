// SPDX-License-Identifier: GPL-3.0-only
// Upgrades: crek_version in the config, assets/migrations.json, the steps crek-config-check lists
// between the config's version and the plugin's, and --mark-migrated.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  loadMigrations, migrationsProblems, upgradePlan, compareVersions, valuesAt, holds, withVersion, pluginVersion, KINDS,
} from '../assets/crek-migrations.mjs';
import { loadI18n } from '../assets/crek-i18n.mjs';
import './fixtures/chrome-shared-env.mjs';

const SCRIPT = fileURLToPath(new URL('../assets/crek-config-check.mjs', import.meta.url));
const SCHEMA = JSON.parse(readFileSync(fileURLToPath(new URL('../assets/crek.schema.json', import.meta.url)), 'utf8'));
const BOOTSTRAP = readFileSync(fileURLToPath(new URL('../skills/apply/references/bootstrap.md', import.meta.url)), 'utf8');
const M = loadMigrations();
const PLUGIN = pluginVersion();
let dir;

const OLD = {
  version: 2,
  candidate: { name: 'Jane Doe', email: 'jane@example.com' },
  criteria: { blockers: { contract_types: ['b2b'], min_rate: { amount: 150, unit: 'hour', currency: 'PLN' }, work_modes: ['remote'] } },
  cv: { master: 'cv.pdf', dir: 'CV', build_template: 'CV/Base/build_cv.py' },
  db: { backend: 'sqlite', path_or_url: 'crek.db' },
  pipeline: { silence_means: 'rejection' },
  presentation: { language: 'en' },
};

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'crek-test-migrations-'));
  writeFileSync(join(dir, 'cv.pdf'), '%PDF-1.4 test');
});
after(() => rmSync(dir, { recursive: true, force: true }));

function check(cfg, ...args) {
  const path = join(dir, 'crek.config.json');
  writeFileSync(path, typeof cfg === 'string' ? cfg : JSON.stringify(cfg, null, 2), { mode: 0o600 });
  const r = spawnSync(process.execPath, [SCRIPT, path, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, path };
}

test('migrations.json is sound: format, versions, kinds, EN/PL texts, decisions with i18n questions, conditions', () => {
  assert.deepEqual(migrationsProblems(M, { i18n: loadI18n() }), []);
  assert.ok(M.versions.some((v) => v.version === '1.13.0'));
  assert.ok(M.versions.every((v) => compareVersions(v.version, PLUGIN) <= 0), 'no step for a version after the plugin');
  const kinds = new Set(M.versions.flatMap((v) => v.steps.map((s) => s.kind)));
  for (const k of ['config', 'decision', 'database', 'server', 'one_time']) assert.ok(kinds.has(k), k);
  assert.ok([...kinds].every((k) => KINDS.includes(k)));
  assert.match(migrationsProblems({ format: 1, versions: [{ version: '1.0', steps: [{ id: 'x', kind: 'decision', required: 'yes', title: { en: 'x' }, do: { en: 'x', pl: 'x' }, when: { bogus: 1 } }] }] }).join('\n'),
    /not x\.y\.z[\s\S]*kind|required must be|title needs en and pl|needs its question|unknown condition bogus/);
});

test('every config path a 1.13.0 step sets is in the schema; a removed one is not', () => {
  const inSchema = (path) => {
    let node = SCHEMA;
    for (const part of path.split('.')) {
      if (part === '*') { node = node.items; continue; }
      node = node?.properties?.[part];
      if (!node) return false;
    }
    return true;
  };
  const steps = M.versions.find((v) => v.version === '1.13.0').steps;
  for (const s of steps.filter((x) => x.path && x.kind !== 'config')) assert.ok(inSchema(s.path), s.path);
  assert.equal(inSchema('cv.build_template'), false);
  assert.equal(inSchema('pipeline.silence_means'), false);
  assert.ok(SCHEMA.properties.crek_version);
});

test('the decisions ask the bootstrap interview\'s questions (the same i18n keys)', () => {
  for (const s of M.versions.flatMap((v) => v.steps).filter((x) => x.kind === 'decision')) {
    assert.ok(BOOTSTRAP.includes(`\`${s.question}\``), `bootstrap.md asks ${s.question}`);
  }
  assert.match(BOOTSTRAP, /--mark-migrated/);
});

test('no crek_version: the 1.13.0 steps, with what is already done detected', () => {
  const plan = upgradePlan(OLD, { plugin: '1.13.0' });
  assert.equal(plan.pending, true);
  assert.equal(plan.config_version, null);
  const st = Object.fromEntries(plan.steps.map((s) => [s.id, s.status]));
  assert.equal(st['cv-build-template-removed'], 'todo');
  assert.equal(st['pipeline-silence'], 'todo');
  assert.equal(st['db-init-posting-text'], 'check');
  assert.equal(st['http-api-token'], 'n/a');
  const fixed = { ...OLD, cv: { master: 'cv.pdf', dir: 'CV', language: 'en' }, pipeline: { silence_after_days: 21, silence_status: 'rejected' } };
  const st2 = Object.fromEntries(upgradePlan(fixed, { plugin: '1.13.0' }).steps.map((s) => [s.id, s.status]));
  assert.equal(st2['cv-build-template-removed'], 'n/a', 'no build_template: nothing to remove');
  assert.equal(st2['pipeline-silence'], 'done');
  assert.equal(st2['cv-language'], 'done');
  const http = { ...fixed, db: { backend: 'http-api', path_or_url: 'https://crek.example.org/api.php', token: 'a'.repeat(64) } };
  const st3 = Object.fromEntries(upgradePlan(http, { plugin: '1.13.0' }).steps.map((s) => [s.id, s.status]));
  assert.equal(st3['http-api-token'], 'done');
  assert.equal(st3['http-api-deploy'], 'check');
  assert.equal(st3['db-init-posting-text'], 'n/a');
  assert.equal(upgradePlan(OLD, { plugin: '1.13.0', inventoryCurrent: true }).steps.find((s) => s.id === 'profile-inventory-refresh').status, 'done');
});

test('crek_version equal to the plugin: no steps; newer: a warning', () => {
  assert.deepEqual(upgradePlan({ ...OLD, crek_version: PLUGIN }).steps, []);
  const r = check({ ...OLD, crek_version: PLUGIN });
  assert.doesNotMatch(r.out, /Upgrade|upgrade step/);
  const newer = check({ ...OLD, crek_version: '99.0.0' });
  assert.match(newer.out, /newer than this plugin/);
});

test('config-check: the steps in the report and in --json; never an error; --mark-migrated sets the version with the smallest change', () => {
  const r = check(OLD);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /WARNING\s+this config is for a crek older than 1\.13\.0/);
  assert.match(r.out, /\[todo\]\s+1\.13\.0 config\s+required\s+cv-build-template-removed/);
  const j = check(OLD, '--json');
  const out = JSON.parse(j.out);
  assert.equal(out.upgrade.pending, true);
  const step = out.upgrade.steps.find((s) => s.id === 'cv-language');
  assert.equal(step.status, 'todo');
  assert.ok(step.do.en && step.do.pl && step.question);
  const text = JSON.stringify(OLD, null, 2);
  const m = check(text, '--mark-migrated');
  assert.equal(m.code, 0);
  const after = readFileSync(m.path, 'utf8');
  assert.equal(JSON.parse(after).crek_version, PLUGIN);
  assert.equal(after.split('\n').length, text.split('\n').length + 1, 'one line added');
  assert.doesNotMatch(check(after).out, /upgrade step/);
  assert.equal(check({ ...OLD, crek_version: 'one' }).code, 1);
});

test('helpers: versions, paths with *, conditions, withVersion', () => {
  assert.equal(compareVersions('1.12.3', '1.13.0'), -1);
  assert.equal(compareVersions(null, '1.0.0'), -1);
  assert.equal(compareVersions('1.13.0', '1.13.0'), 0);
  const cfg = { browser: { browsers: [{ notes: 'forms in isolatedContext' }, { notes: 'ok' }] }, cv: { rules: ['a', { rule: 'b', forbid: ['x'] }] } };
  assert.deepEqual(valuesAt(cfg, 'browser.browsers.*.notes'), ['forms in isolatedContext', 'ok']);
  assert.equal(holds({ none_matches: { path: 'browser.browsers.*.notes', regex: 'isolatedContext' } }, cfg), false);
  assert.equal(holds({ any_item_has: { path: 'cv.rules', key: 'forbid' } }, cfg), true);
  assert.equal(holds({ not: { present: 'cv.language' } }, cfg), true);
  assert.equal(JSON.parse(withVersion('{\n  "version": 2\n}\n', '1.13.0')).crek_version, '1.13.0');
  assert.equal(JSON.parse(withVersion('{"crek_version": "1.13.0", "version": 2}', '1.14.0')).crek_version, '1.14.0');
});

test('backup: before --mark-migrated writes, the old config (and a sqlite file) is copied 0600 into <config dir>/tmp/crek-backups/', async () => {
  const { statSync, readdirSync } = await import('node:fs');
  const { backup } = await import('../assets/crek-migrations.mjs');
  writeFileSync(join(dir, 'crek.db'), 'SQLite format 3 (fake)');
  const text = JSON.stringify(OLD, null, 2);
  const m = check(text, '--mark-migrated');
  assert.equal(m.code, 0, m.out);
  const bdir = join(dir, 'tmp', 'crek-backups');
  const files = readdirSync(bdir);
  const cfgCopy = files.find((f) => /^crek\.config\.json\.pre-1\.13\.0\.\d{8}-\d{4}/.test(f));
  assert.ok(cfgCopy, files.join(', '));
  assert.equal(readFileSync(join(bdir, cfgCopy), 'utf8'), text, 'the copy is the config before the write');
  assert.equal(statSync(join(bdir, cfgCopy)).mode & 0o777, 0o600);
  assert.equal(statSync(bdir).mode & 0o777, 0o700);
  assert.ok(files.some((f) => /^crek\.db\.pre-1\.13\.0\./.test(f)), 'the sqlite file too');
  assert.match(m.out, new RegExp(`backup: ${bdir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  // --backup alone writes nothing else; two backups in one minute do not overwrite each other
  const before = readFileSync(m.path, 'utf8');
  const b = check(before, '--backup');
  assert.equal(b.code, 0);
  assert.equal(readFileSync(m.path, 'utf8'), before);
  const again = backup(m.path, JSON.parse(before));
  assert.ok(again.every((p) => (statSync(p).mode & 0o777) === 0o600));
  assert.equal(new Set(readdirSync(bdir)).size, readdirSync(bdir).length);
  assert.ok(readdirSync(bdir).some((f) => f.includes(`.${PLUGIN}.`)), 'named after the version it was');
});

test('withVersion never lands in a nested object', () => {
  const nested = '{\n  "agents": {\n    "version": 3\n  },\n  "version": 2\n}\n';
  const out = JSON.parse(withVersion(nested, '1.13.0'));
  assert.equal(out.crek_version, '1.13.0');
  assert.equal(out.agents.crek_version, undefined);
  const noTop = '{\n  "db": {\n    "version": 1\n  }\n}\n';
  const o2 = JSON.parse(withVersion(noTop, '1.13.0'));
  assert.equal(o2.crek_version, '1.13.0');
  assert.equal(o2.db.crek_version, undefined);
});

test('backups: a real SQLite file is copied consistently (VACUUM INTO); only the newest 10 of each file are kept; the db step is checked on SQLite', async () => {
  const { readdirSync } = await import('node:fs');
  const { backup, KEEP_BACKUPS, sqliteHasPosting } = await import('../assets/crek-migrations.mjs');
  const { openDb } = await import('../assets/crek-db.mjs');
  const d = mkdtempSync(join(tmpdir(), 'crek-test-backup-'));
  try {
    const cfgPath = join(d, 'crek.config.json');
    const cfg = { version: 2, db: { backend: 'sqlite', path_or_url: 'crek.db' } };
    writeFileSync(cfgPath, JSON.stringify(cfg));
    assert.equal(sqliteHasPosting(cfgPath, cfg), null, 'no file yet: cannot tell');
    const db = await openDb(cfg.db, { baseDir: d, create: true });
    await db.init();
    await db.insertJob({ title: 'x', status: 'new' });
    await db.close();
    assert.equal(sqliteHasPosting(cfgPath, cfg), true);
    for (let i = 0; i < KEEP_BACKUPS + 3; i++) backup(cfgPath, cfg, { now: new Date(2026, 10, 22, 10, i) });
    const files = readdirSync(join(d, 'tmp', 'crek-backups'));
    assert.equal(files.filter((f) => f.startsWith('crek.config.json.')).length, KEEP_BACKUPS);
    assert.equal(files.filter((f) => f.startsWith('crek.db.')).length, KEEP_BACKUPS);
    assert.ok(!files.some((f) => f.includes('-wal.')), 'VACUUM INTO: one file, no -wal copy');
    const plan = upgradePlan({ ...cfg }, { plugin: '1.13.0', dbHasPosting: true });
    assert.equal(plan.steps.find((s) => s.id === 'db-init-posting-text').status, 'done');
    assert.equal(upgradePlan({ ...cfg }, { plugin: '1.13.0' }).steps.find((s) => s.id === 'db-init-posting-text').status, 'check');
  } finally { rmSync(d, { recursive: true, force: true }); }
});
