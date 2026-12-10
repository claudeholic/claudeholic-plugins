// SPDX-License-Identifier: GPL-3.0-only
// cs-migrate: the user config is brought up to the plugin's version once — new settings added with
// their defaults, the user's values and layout kept, a backup made, safe with two sessions at once;
// broken files, newer files and the project file are left alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync, readdirSync, statSync, utimesSync, symlinkSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkConfig, loadConfig, pluginVersion, DEFAULTS, PROJECT_FILE } from '../lib/cs-config.mjs';
import {
  loadMigrations, migrationsProblems, migrationPlan, applyPlan, scanJson, insertMember, migrateUserConfig, migrationReport,
  backupConfig, KEEP_BACKUPS, BACKUP_DIR,
} from '../lib/cs-migrate.mjs';

const REAL_USER_FILE = join(homedir(), '.claude', 'chrome-shared.config.json');
const REAL_USER_FILE_EXISTED = existsSync(REAL_USER_FILE);
const REAL_USER_FILE_TEXT = REAL_USER_FILE_EXISTED ? readFileSync(REAL_USER_FILE, 'utf8') : null;
const MIGRATIONS = loadMigrations();
const CONFIG_CLI = fileURLToPath(new URL('../bin/chrome-shared-config', import.meta.url));
const WINDOW_CLI = fileURLToPath(new URL('../bin/chrome-shared-window', import.meta.url));
const LIB = new URL('../lib/cs-migrate.mjs', import.meta.url).href;

// The file chrome-shared 1.8.1 wrote when there was no config (newConfig of 1.8.1).
const FILE_181 = `{
  "$schema": "https://raw.githubusercontent.com/claudeholic/claudeholic-plugins/master/plugins/chrome-shared/assets/chrome-shared.schema.json",
  "version": 1,
  "chrome_shared_version": "1.8.1",
  "window": {
    "mode": "off"
  }
}
`;

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'cs-mig-'));
  const dir = join(root, 'home', '.claude');
  mkdirSync(dir, { recursive: true });
  const env = { CS_USER_CONFIG: join(dir, 'chrome-shared.config.json') };
  return { root, dir, env, file: env.CS_USER_CONFIG, done: () => rmSync(root, { recursive: true, force: true }) };
}
const backups = (sb) => (existsSync(join(sb.dir, BACKUP_DIR)) ? readdirSync(join(sb.dir, BACKUP_DIR)) : []);

test('migrations.json is sound: versions in order, adds only defaults of the plugin', () => {
  assert.deepEqual(migrationsProblems(MIGRATIONS), []);
  assert.ok(MIGRATIONS.versions.some((v) => v.version === pluginVersion()), 'the plugin version has its entry');
  const strip = (v) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, strip(x)])) : v);
  for (const v of MIGRATIONS.versions) {
    for (const s of v.steps.filter((x) => x.kind === 'add')) {
      // Adding a setting must change nothing the user gets: its value is the plugin's default
      // (without the null "not set" leaves, which the format does not accept in a file).
      const def = s.path.split('.').reduce((o, k) => o?.[k], DEFAULTS);
      assert.deepEqual(s.value, strip(def), `${v.version} ${s.id}`);
    }
  }
  assert.match(migrationsProblems({ format: 1, versions: [{ version: '1.9.0', steps: [] }, { version: '1.8.0', steps: [] }] }).join(), /ascending/);
  assert.match(migrationsProblems({ format: 1, versions: [{ version: '1.9.0', steps: [{ id: 'a', kind: 'add', path: 'x' }] }] }).join(), /needs its value/);
  assert.match(migrationsProblems({ format: 1, versions: [{ version: '1.9.0', steps: [{ id: 'a', kind: 'drop' }] }] }).join(), /kind drop/);
});

test('plan: 1.8.1 → 1.9.0 adds the three 1.9.0 sections, keeps window.mode', () => {
  const p = migrationPlan(JSON.parse(FILE_181), { plugin: '1.9.0', migrations: MIGRATIONS });
  assert.equal(p.pending, true);
  assert.deepEqual(p.add.map((a) => a.path), ['anchors.foreign', 'experimental.window_icon', 'experimental.window_desktop']);
  assert.deepEqual(p.info, []);
  // A file from 1.8.0 with "shared" (what 1.8.0 wrote): the 1.8.1 note, mode kept.
  const p0 = migrationPlan({ version: 1, chrome_shared_version: '1.8.0', window: { mode: 'shared' } }, { plugin: '1.9.0', migrations: MIGRATIONS });
  assert.deepEqual(p0.info.map((i) => i.id), ['mode-default-off']);
  assert.equal(p0.add.length, 3);
  // No chrome_shared_version: older than any — window.mode added too when missing.
  const pn = migrationPlan({ version: 1 }, { plugin: '1.9.0', migrations: MIGRATIONS });
  assert.deepEqual(pn.add.map((a) => a.path), ['window.mode', 'anchors.foreign', 'experimental.window_icon', 'experimental.window_desktop']);
  // Up to date or newer: nothing.
  assert.equal(migrationPlan({ version: 1, chrome_shared_version: '1.9.0' }, { plugin: '1.9.0', migrations: MIGRATIONS }).pending, false);
  assert.equal(migrationPlan({ version: 1, chrome_shared_version: '2.0.0' }, { plugin: '1.9.0', migrations: MIGRATIONS }).pending, false);
  // Steps of versions after the plugin's are not taken.
  assert.equal(migrationPlan(JSON.parse(FILE_181), { plugin: '1.8.2', migrations: MIGRATIONS }).add.length, 0);
});

test('plan: a section the user has is kept whole, even partly filled', () => {
  const cfg = { version: 1, chrome_shared_version: '1.8.1', window: { mode: 'isolated' },
    experimental: { window_icon: { enabled: true } }, anchors: { foreign: [{ owner: 'myapp', url_contains: 'myapp-anchor.html' }] } };
  const p = migrationPlan(cfg, { plugin: '1.9.0', migrations: MIGRATIONS });
  assert.deepEqual(p.add.map((a) => a.path), ['experimental.window_desktop']);
  assert.deepEqual(p.kept.map((k) => k.path), ['anchors.foreign', 'experimental.window_icon']);
  const { text } = applyPlan(JSON.stringify(cfg, null, 2), p);
  const out = JSON.parse(text);
  assert.deepEqual(out.experimental.window_icon, { enabled: true });
  assert.deepEqual(out.anchors.foreign, cfg.anchors.foreign);
  assert.equal(out.window.mode, 'isolated');
  assert.equal(out.chrome_shared_version, '1.9.0');
});

test('apply: the 1.8.1 file — the old text stays as it was, the sections appended in its layout', () => {
  const p = migrationPlan(JSON.parse(FILE_181), { plugin: '1.9.0', migrations: MIGRATIONS });
  const { text, rewritten } = applyPlan(FILE_181, p);
  assert.equal(rewritten, false);
  assert.equal(text, `{
  "$schema": "https://raw.githubusercontent.com/claudeholic/claudeholic-plugins/master/plugins/chrome-shared/assets/chrome-shared.schema.json",
  "version": 1,
  "chrome_shared_version": "1.9.0",
  "window": {
    "mode": "off"
  },
  "anchors": {
    "foreign": []
  },
  "experimental": {
    "window_icon": {
      "enabled": false,
      "source": "session_name",
      "session_name": {
        "words": 1,
        "max_chars": 5
      },
      "directory": {
        "max_chars": 10
      }
    },
    "window_desktop": {
      "enabled": false,
      "if_missing": "stay"
    }
  }
}
`);
  assert.deepEqual(checkConfig(JSON.parse(text), { plugin: '1.9.0' }), { errors: [], warnings: [], notes: [] });
});

test('apply: other layouts — 4-space and tab indents, one-line objects, empty objects, no version field', () => {
  const four = '{\n    "version": 1,\n    "chrome_shared_version": "1.8.1",\n    "window": { "mode": "shared" },\n    "experimental": {}\n}\n';
  const p4 = migrationPlan(JSON.parse(four), { plugin: '1.9.0', migrations: MIGRATIONS });
  const r4 = applyPlan(four, p4);
  assert.equal(r4.rewritten, false);
  assert.ok(r4.text.startsWith('{\n    "version": 1,\n    "chrome_shared_version": "1.9.0",\n    "window": { "mode": "shared" },\n    "experimental": {\n        "window_icon": {\n            "enabled": false,'), r4.text);
  assert.equal(JSON.parse(r4.text).window.mode, 'shared');

  const tabs = '{\n\t"version": 1,\n\t"chrome_shared_version": "1.8.1"\n}';
  const rt = applyPlan(tabs, migrationPlan(JSON.parse(tabs), { plugin: '1.9.0', migrations: MIGRATIONS }));
  assert.equal(rt.rewritten, false);
  assert.match(rt.text, /\n\t"anchors": \{\n\t\t"foreign": \[\]\n\t\}/);
  assert.equal(rt.text.endsWith('}'), true, 'no newline added at the end when there was none');

  const oneLine = JSON.stringify({ version: 1, chrome_shared_version: '1.8.1', window: { mode: 'off' } });
  const r1 = applyPlan(oneLine, migrationPlan(JSON.parse(oneLine), { plugin: '1.9.0', migrations: MIGRATIONS }));
  assert.equal(r1.rewritten, false);
  assert.equal(r1.text.includes('\n'), false, 'a one-line file stays on one line');
  assert.equal(JSON.parse(r1.text).experimental.window_desktop.if_missing, 'stay');

  // No chrome_shared_version at all: it goes right after "version".
  const nov = '{\n  "version": 1,\n  "window": {\n    "mode": "off"\n  }\n}\n';
  const rn = applyPlan(nov, migrationPlan(JSON.parse(nov), { plugin: '1.9.0', migrations: MIGRATIONS }));
  assert.ok(rn.text.startsWith('{\n  "version": 1,\n  "chrome_shared_version": "1.9.0",\n  "window": {\n    "mode": "off"\n  },\n  "anchors"'), rn.text);

  // Strings with braces, quotes and an escaped quote do not confuse the scan.
  const tricky = '{\n  "version": 1,\n  "chrome_shared_version": "1.8.1",\n  "anchors": {\n    "foreign": [\n      { "owner": "abc", "url_contains": "a}\\"{b[" }\n    ]\n  }\n}\n';
  const rx = applyPlan(tricky, migrationPlan(JSON.parse(tricky), { plugin: '1.9.0', migrations: MIGRATIONS }));
  assert.equal(rx.rewritten, false);
  assert.equal(JSON.parse(rx.text).anchors.foreign[0].url_contains, 'a}"{b[');
  assert.ok(rx.text.includes('      { "owner": "abc", "url_contains": "a}\\"{b[" }\n    ]\n  },\n  "experimental"'), rx.text);
});

test('scanJson and insertMember', () => {
  const t = '{"a": {"b": [1, {"c": 2}]}, "d": "}"}';
  const m = scanJson(t);
  assert.deepEqual([...m.keys()], ['', 'a']);
  assert.deepEqual(m.get('').members.map((x) => x.key), ['a', 'd']);
  assert.equal(t.slice(m.get('a').open, m.get('a').close + 1), '{"b": [1, {"c": 2}]}');
  assert.deepEqual(JSON.parse(insertMember(t, 'a', 'x', { y: 1 })), { a: { b: [1, { c: 2 }], x: { y: 1 } }, d: '}' });
  assert.deepEqual(Object.keys(JSON.parse(insertMember(t, '', 'z', 1, 'a'))), ['a', 'z', 'd']);
  assert.throws(() => insertMember(t, 'nope', 'x', 1), /no object/);
});

test('migrate: the file, the backup (0600, in 0700), the report; then nothing on the next run', () => {
  const sb = sandbox();
  try {
    writeFileSync(sb.file, FILE_181, { mode: 0o644 });
    const r = migrateUserConfig({ env: sb.env, plugin: '1.9.0', now: new Date(2026, 11, 10, 9, 5) });
    assert.equal(r.status, 'migrated', JSON.stringify(r));
    assert.equal(r.from, '1.8.1');
    assert.deepEqual(r.added.map((a) => a.path), ['anchors.foreign', 'experimental.window_icon', 'experimental.window_desktop']);
    const after = JSON.parse(readFileSync(sb.file, 'utf8'));
    assert.equal(after.chrome_shared_version, '1.9.0');
    assert.equal(after.window.mode, 'off');
    assert.equal(statSync(sb.file).mode & 0o777, 0o644, 'the file keeps its permissions');
    assert.equal(r.backup, join(sb.dir, BACKUP_DIR, 'chrome-shared.config.json.1.8.1.20261210-0905'));
    assert.equal(readFileSync(r.backup, 'utf8'), FILE_181);
    assert.equal(statSync(r.backup).mode & 0o777, 0o600);
    assert.equal(statSync(join(sb.dir, BACKUP_DIR)).mode & 0o777, 0o700);
    assert.equal(existsSync(`${sb.file}.migrating`), false, 'the lock is gone');
    assert.deepEqual(readdirSync(sb.dir).sort(), [BACKUP_DIR, 'chrome-shared.config.json'], 'no temporary file left');
    const lines = migrationReport(r);
    assert.match(lines[0], /from chrome-shared 1\.8\.1 to 1\.9\.0/);
    assert.ok(lines.some((l) => l.includes('experimental.window_icon')));
    // Once: the next run changes nothing and makes no backup.
    const text = readFileSync(sb.file, 'utf8');
    assert.equal(migrateUserConfig({ env: sb.env, plugin: '1.9.0' }).status, 'none');
    assert.equal(readFileSync(sb.file, 'utf8'), text);
    assert.equal(backups(sb).length, 1);
    assert.deepEqual(migrationReport({ status: 'none' }), []);
  } finally { sb.done(); }
});

test('migrate: the effective settings are the same before and after', () => {
  const sb = sandbox();
  try {
    for (const src of [FILE_181, JSON.stringify({ version: 1, chrome_shared_version: '1.8.0', window: { mode: 'shared' }, experimental: { window_icon: { enabled: true, source: 'text', text: ['X'] } } })]) {
      writeFileSync(sb.file, src);
      const before = loadConfig({ cwd: sb.root, env: sb.env, home: sb.root, plugin: '1.9.0', projectPath: null }).settings;
      assert.equal(migrateUserConfig({ env: sb.env, plugin: '1.9.0' }).status, 'migrated');
      const after = loadConfig({ cwd: sb.root, env: sb.env, home: sb.root, plugin: '1.9.0', projectPath: null });
      assert.deepEqual(after.errors, []);
      assert.deepEqual(after.settings, before);
      assert.deepEqual(after.sources[0].notes, [], 'no "written for an older version" note left');
    }
  } finally { sb.done(); }
});

test('migrate: a broken file, a file with errors, a newer file, no file — left alone', () => {
  const sb = sandbox();
  try {
    assert.equal(migrateUserConfig({ env: sb.env, plugin: '1.9.0' }).status, 'none');
    assert.equal(existsSync(sb.file), false, 'no file is created');
    for (const [text, status] of [
      ['{ broken', 'invalid'],
      [JSON.stringify({ version: 1, chrome_shared_version: '1.8.1', window: { mode: 'incognito' } }), 'invalid'],
      [JSON.stringify({ version: 2, chrome_shared_version: '1.8.1' }), 'invalid'],
      [JSON.stringify({ version: 1, chrome_shared_version: '2.0.0' }), 'none'],
    ]) {
      writeFileSync(sb.file, text);
      assert.equal(migrateUserConfig({ env: sb.env, plugin: '1.9.0' }).status, status, text);
      assert.equal(readFileSync(sb.file, 'utf8'), text);
    }
    assert.deepEqual(backups(sb), []);
  } finally { sb.done(); }
});

test('migrate: a lock held by another session — busy, untouched; a stale lock is taken over', () => {
  const sb = sandbox();
  try {
    writeFileSync(sb.file, FILE_181);
    writeFileSync(`${sb.file}.migrating`, '');
    assert.equal(migrateUserConfig({ env: sb.env, plugin: '1.9.0' }).status, 'busy');
    assert.equal(readFileSync(sb.file, 'utf8'), FILE_181);
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${sb.file}.migrating`, old, old);
    assert.equal(migrateUserConfig({ env: sb.env, plugin: '1.9.0' }).status, 'migrated');
    assert.equal(existsSync(`${sb.file}.migrating`), false);
  } finally { sb.done(); }
});

test('migrate: two sessions at once — one migrates, one backup, a whole file', async () => {
  const sb = sandbox();
  try {
    writeFileSync(sb.file, FILE_181);
    const code = `const { migrateUserConfig } = await import(${JSON.stringify(LIB)});
      process.stdout.write(migrateUserConfig({ plugin: '1.9.0' }).status);`;
    const run = () => new Promise((res) => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, ...sb.env } });
      let out = '';
      p.stdout.on('data', (d) => { out += d; });
      p.on('close', () => res(out));
    });
    const results = await Promise.all([run(), run(), run(), run()]);
    assert.equal(results.filter((s) => s === 'migrated').length, 1, results.join());
    assert.ok(results.every((s) => ['migrated', 'busy', 'none'].includes(s)), results.join());
    assert.equal(JSON.parse(readFileSync(sb.file, 'utf8')).chrome_shared_version, '1.9.0');
    assert.equal(backups(sb).length, 1);
  } finally { sb.done(); }
});

test('migrate: a symlinked user file — the target is updated, the link stays', () => {
  const sb = sandbox();
  try {
    const target = join(sb.root, 'dotfiles-chrome-shared.json');
    writeFileSync(target, FILE_181);
    symlinkSync(target, sb.file);
    assert.equal(migrateUserConfig({ env: sb.env, plugin: '1.9.0' }).status, 'migrated');
    assert.equal(lstatSync(sb.file).isSymbolicLink(), true);
    assert.equal(JSON.parse(readFileSync(target, 'utf8')).chrome_shared_version, '1.9.0');
  } finally { sb.done(); }
});

test('backups: at most KEEP_BACKUPS, the newest kept', () => {
  const sb = sandbox();
  try {
    writeFileSync(sb.file, FILE_181);
    for (let i = 0; i < KEEP_BACKUPS + 3; i++) backupConfig(sb.file, '1.8.1', { now: new Date(2026, 0, 1, 0, i) });
    assert.equal(backups(sb).length, KEEP_BACKUPS);
  } finally { sb.done(); }
});

test('CLI: chrome-shared-config migrates the user file, never the project file', () => {
  const sb = sandbox();
  try {
    const home = join(sb.root, 'home');
    const proj = join(home, 'proj');
    mkdirSync(proj);
    writeFileSync(sb.file, FILE_181);
    const projectText = JSON.stringify({ version: 1, chrome_shared_version: '1.8.1', window: { mode: 'isolated' } });
    writeFileSync(join(proj, PROJECT_FILE), projectText);
    const env = { ...process.env, ...sb.env, HOME: home, CLAUDE_CODE_SESSION_ID: '', CLAUDE_PID: '' };
    let r = spawnSync(process.execPath, [CONFIG_CLI], { cwd: proj, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /updated .*chrome-shared\.config\.json from chrome-shared 1\.8\.1 to /);
    assert.match(r.stdout, /\+ experimental\.window_desktop/);
    assert.match(r.stdout, /project file sets only the fields it overrides/);
    assert.equal(readFileSync(join(proj, PROJECT_FILE), 'utf8'), projectText, 'the project file is not touched');
    assert.equal(JSON.parse(readFileSync(sb.file, 'utf8')).chrome_shared_version, pluginVersion());
    r = spawnSync(process.execPath, [CONFIG_CLI, '--json'], { cwd: proj, env, encoding: 'utf8' });
    assert.equal(JSON.parse(r.stdout).migration, null, 'once');
  } finally { sb.done(); }
});

test('CLI: chrome-shared-window (any command) migrates before it reads the config, report on stderr', () => {
  const sb = sandbox();
  try {
    writeFileSync(sb.file, FILE_181);
    const env = { ...process.env, ...sb.env, HOME: join(sb.root, 'home'), CLAUDE_CODE_SESSION_ID: 'cs-migrate-test', CLAUDE_PID: '',
      CS_CHROME_PORT: '1', CS_PROXY_PORT: '1' };
    // `open` with anchors off (the 1.8.1 file) refuses before it talks to the browser.
    const r = spawnSync(process.execPath, [WINDOW_CLI, 'open'], { cwd: sb.root, env, encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /anchored session windows are off/);
    assert.match(r.stderr, /chrome-shared-window: updated .* from chrome-shared 1\.8\.1/);
    assert.equal(JSON.parse(readFileSync(sb.file, 'utf8')).chrome_shared_version, pluginVersion());
  } finally { sb.done(); }
});

test('the real user file is never created or changed by the tests', () => {
  assert.equal(existsSync(REAL_USER_FILE), REAL_USER_FILE_EXISTED);
  if (REAL_USER_FILE_EXISTED) assert.equal(readFileSync(REAL_USER_FILE, 'utf8'), REAL_USER_FILE_TEXT);
});
