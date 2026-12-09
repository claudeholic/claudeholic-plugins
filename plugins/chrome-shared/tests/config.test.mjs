// SPDX-License-Identifier: GPL-3.0-only
// cs-config: two files of one format (user, project), merged field by field; a broken file is
// reported and not used; the schema and the hand-written checks agree on the fields.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  checkConfig, loadConfig, findProjectConfig, compareVersions, newConfig, pluginVersion,
  PROJECT_FILE, SCHEMA_PATH, MODES, DEFAULTS,
} from '../lib/cs-config.mjs';

const CLI = fileURLToPath(new URL('../bin/chrome-shared-config', import.meta.url));
const ok = (mode, v = '1.8.0') => ({ version: 1, chrome_shared_version: v, window: { mode } });

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'cs-cfg-'));
  const home = join(root, 'home');
  const proj = join(home, 'proj', 'sub');
  mkdirSync(proj, { recursive: true });
  const env = { CS_USER_CONFIG: join(home, '.claude', 'chrome-shared.config.json') };
  mkdirSync(join(home, '.claude'));
  return { root, home, proj, env, done: () => rmSync(root, { recursive: true, force: true }) };
}

test('compareVersions', () => {
  assert.equal(compareVersions('1.8.0', '1.8.0'), 0);
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(compareVersions('1.7.0', '1.8.0'), -1);
});

test('checkConfig: a good file, and every kind of problem', () => {
  assert.deepEqual(checkConfig(ok('shared'), { plugin: '1.8.0' }), { errors: [], warnings: [], notes: [] });
  assert.match(checkConfig({ chrome_shared_version: '1.8.0' }).errors.join(), /version is missing/);
  assert.match(checkConfig({ ...ok('shared'), version: 2 }).errors.join(), /newer chrome-shared/);
  assert.match(checkConfig({ version: 1 }, { plugin: '1.8.0' }).warnings.join(), /chrome_shared_version is missing/);
  assert.match(checkConfig({ ...ok('shared'), chrome_shared_version: 'x' }).errors.join(), /expected a version/);
  assert.match(checkConfig(ok('shared', '1.9.0'), { plugin: '1.8.0' }).warnings.join(), /newer than this plugin/);
  assert.match(checkConfig(ok('shared', '1.7.0'), { plugin: '1.8.0' }).notes.join(), /written for chrome-shared 1.7.0/);
  assert.match(checkConfig(ok('incognito')).errors.join(), /window.mode/);
  assert.match(checkConfig({ ...ok('shared'), extra: 1 }).warnings.join(), /extra is not a field/);
  assert.match(checkConfig([]).errors.join(), /JSON object/);
});

test('the schema lists the same fields and modes as the checks', () => {
  const s = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
  assert.deepEqual(Object.keys(s.properties).sort(), ['$schema', 'chrome_shared_version', 'version', 'window']);
  assert.deepEqual(s.properties.window.properties.mode.enum, MODES);
  assert.equal(s.properties.window.properties.mode.default, DEFAULTS.window.mode);
  assert.equal(s.properties.version.const, 1);
});

test('no file: the default mode is shared', () => {
  const sb = sandbox();
  try {
    const c = loadConfig({ cwd: sb.proj, env: sb.env, home: sb.home, plugin: '1.8.0' });
    assert.equal(c.settings.window.mode, 'shared');
    assert.equal(c.origin['window.mode'], 'default');
    assert.deepEqual(c.errors, []);
  } finally { sb.done(); }
});

test('the project file wins over the user file, field by field; a flag wins over both', () => {
  const sb = sandbox();
  try {
    writeFileSync(sb.env.CS_USER_CONFIG, JSON.stringify(ok('isolated')));
    let c = loadConfig({ cwd: sb.proj, env: sb.env, home: sb.home, plugin: '1.8.0' });
    assert.equal(c.settings.window.mode, 'isolated');
    assert.equal(c.origin['window.mode'], 'user');
    // A project file that sets no window.mode does not reset the user's.
    writeFileSync(join(sb.home, 'proj', PROJECT_FILE), JSON.stringify({ version: 1, chrome_shared_version: '1.8.0' }));
    c = loadConfig({ cwd: sb.proj, env: sb.env, home: sb.home, plugin: '1.8.0' });
    assert.equal(c.settings.window.mode, 'isolated');
    writeFileSync(join(sb.home, 'proj', PROJECT_FILE), JSON.stringify(ok('shared')));
    c = loadConfig({ cwd: sb.proj, env: sb.env, home: sb.home, plugin: '1.8.0' });
    assert.equal(c.settings.window.mode, 'shared');
    assert.equal(c.origin['window.mode'], 'project');
    c = loadConfig({ cwd: sb.proj, env: sb.env, home: sb.home, plugin: '1.8.0', flags: { mode: 'isolated' } });
    assert.equal(c.settings.window.mode, 'isolated');
    assert.equal(c.origin['window.mode'], 'flag');
  } finally { sb.done(); }
});

test('a broken file is reported and not used', () => {
  const sb = sandbox();
  try {
    writeFileSync(sb.env.CS_USER_CONFIG, JSON.stringify(ok('isolated')));
    writeFileSync(join(sb.proj, PROJECT_FILE), '{ not json');
    const c = loadConfig({ cwd: sb.proj, env: sb.env, home: sb.home, plugin: '1.8.0' });
    assert.equal(c.settings.window.mode, 'isolated');
    assert.match(c.errors.join(), /project config .* not valid JSON/);
  } finally { sb.done(); }
});

test('findProjectConfig walks up, but not into the home directory', () => {
  const sb = sandbox();
  try {
    assert.equal(findProjectConfig([sb.proj], { home: sb.home }), null);
    writeFileSync(join(sb.home, PROJECT_FILE), '{}');
    assert.equal(findProjectConfig([sb.proj], { home: sb.home }), null, 'a file in the home directory is not a project file');
    writeFileSync(join(sb.home, 'proj', PROJECT_FILE), '{}');
    assert.equal(findProjectConfig([sb.proj], { home: sb.home }), join(sb.home, 'proj', PROJECT_FILE));
    // The session's directory is the second place to look.
    const elsewhere = join(sb.root, 'elsewhere');
    mkdirSync(elsewhere);
    assert.equal(findProjectConfig([elsewhere, join(sb.home, 'proj')], { home: sb.home }), join(sb.home, 'proj', PROJECT_FILE));
  } finally { sb.done(); }
});

test('newConfig writes a valid file of the plugin version', () => {
  const v = pluginVersion();
  const cfg = JSON.parse(newConfig('isolated', v));
  assert.deepEqual(checkConfig(cfg, { plugin: v }), { errors: [], warnings: [], notes: [] });
  assert.equal(cfg.window.mode, 'isolated');
  assert.match(cfg.$schema, /chrome-shared\.schema\.json$/);
});

test('CLI: init writes a project file, check reports it, a second init refuses', () => {
  const sb = sandbox();
  try {
    const env = { ...process.env, ...sb.env, HOME: sb.home, CLAUDE_CODE_SESSION_ID: '', CLAUDE_PID: '' };
    let r = spawnSync(process.execPath, [CLI, 'init', '--project', '--mode', 'isolated'], { cwd: sb.proj, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    r = spawnSync(process.execPath, [CLI, 'init', '--project'], { cwd: sb.proj, env, encoding: 'utf8' });
    assert.equal(r.status, 2);
    r = spawnSync(process.execPath, [CLI, '--json'], { cwd: sb.proj, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.settings.window.mode, 'isolated');
    assert.equal(out.origin['window.mode'], 'project');
  } finally { sb.done(); }
});
