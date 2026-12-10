// SPDX-License-Identifier: GPL-3.0-only
// cs-config: two files of one format (user, project), merged field by field; a broken file is
// reported and not used; the schema and the hand-written checks agree on the fields.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  checkConfig, loadConfig, findProjectConfig, compareVersions, newConfig, pluginVersion, ensureUserConfig, anchorsEnabled,
  PROJECT_FILE, SCHEMA_PATH, MODES, DEFAULTS, ICON_SOURCES, SETTING_PATHS, DESKTOP_IF_MISSING, DESKTOP_LIMITS,
} from '../lib/cs-config.mjs';
import { migrationPlan } from '../lib/cs-migrate.mjs';

const CLI = fileURLToPath(new URL('../bin/chrome-shared-config', import.meta.url));
// Every test points CS_USER_CONFIG (and HOME for the CLI) into a temporary directory: the real
// user file must never be written by the tests. Checked at the end.
const REAL_USER_FILE = join(homedir(), '.claude', 'chrome-shared.config.json');
const REAL_USER_FILE_EXISTED = existsSync(REAL_USER_FILE);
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
  assert.deepEqual(Object.keys(s.properties).sort(), ['$schema', 'anchors', 'chrome_shared_version', 'experimental', 'version', 'window']);
  // Every setting the code merges is in the schema, with the same default.
  for (const path of SETTING_PATHS) {
    const node = path.split('.').reduce((n, k) => n?.properties?.[k], s);
    assert.ok(node, `${path} is in the schema`);
    const def = path.split('.').reduce((o, k) => o?.[k], DEFAULTS);
    if (def !== null) assert.deepEqual(node.default, def, `${path} default`);
  }
  const icon = s.properties.experimental.properties.window_icon.properties;
  assert.deepEqual(icon.source.enum, ICON_SOURCES);
  assert.deepEqual([icon.text.maxItems, icon.text.items.maxLength], [3, 10]);
  assert.deepEqual(s.properties.window.properties.mode.enum, MODES);
  assert.equal(s.properties.window.properties.mode.default, DEFAULTS.window.mode);
  assert.equal(s.properties.version.const, 1);
});

test('no file: the default mode is off — no anchors', () => {
  const sb = sandbox();
  try {
    const c = loadConfig({ cwd: sb.proj, env: sb.env, home: sb.home, plugin: '1.8.0' });
    assert.equal(c.settings.window.mode, 'off');
    assert.equal(anchorsEnabled(c.settings), false);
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

test('no config at all: the user file is written with the defaults and the plugin version', () => {
  const sb = sandbox();
  try {
    const r = ensureUserConfig({ cwd: sb.proj, env: sb.env, home: sb.home, plugin: '1.8.0' });
    assert.deepEqual(r, { created: true, path: sb.env.CS_USER_CONFIG, error: null });
    const cfg = JSON.parse(readFileSync(sb.env.CS_USER_CONFIG, 'utf8'));
    assert.deepEqual(checkConfig(cfg, { plugin: '1.8.0' }), { errors: [], warnings: [], notes: [] });
    assert.equal(cfg.chrome_shared_version, '1.8.0');
    assert.equal(cfg.window.mode, 'off', 'the written defaults keep anchors off');
    // 1.10.0: every section is there with its default (off), as after a migration.
    assert.deepEqual(Object.keys(cfg), ['$schema', 'version', 'chrome_shared_version', 'window', 'anchors', 'experimental']);
    assert.deepEqual(cfg.anchors, { foreign: [] });
    assert.equal(cfg.experimental.window_icon.enabled, false);
    assert.equal(cfg.experimental.window_desktop.enabled, false);
    const c = loadConfig({ cwd: sb.proj, env: sb.env, home: sb.home, plugin: '1.8.0' });
    assert.equal(c.origin['window.mode'], 'user');
  } finally { sb.done(); }
});

test('an existing user file is never rewritten', () => {
  const sb = sandbox();
  try {
    const mine = JSON.stringify(ok('isolated', '1.7.0'));
    writeFileSync(sb.env.CS_USER_CONFIG, mine);
    assert.equal(ensureUserConfig({ cwd: sb.proj, env: sb.env, home: sb.home, plugin: '1.8.0' }).created, false);
    assert.equal(readFileSync(sb.env.CS_USER_CONFIG, 'utf8'), mine);
    // A broken one is not replaced either: it is reported by loadConfig.
    writeFileSync(sb.env.CS_USER_CONFIG, '{ broken');
    assert.equal(ensureUserConfig({ cwd: sb.proj, env: sb.env, home: sb.home, plugin: '1.8.0' }).created, false);
    assert.equal(readFileSync(sb.env.CS_USER_CONFIG, 'utf8'), '{ broken');
  } finally { sb.done(); }
});

test('a project file alone counts as a config: no user file is written, no project file ever is', () => {
  const sb = sandbox();
  try {
    writeFileSync(join(sb.home, 'proj', PROJECT_FILE), JSON.stringify(ok('isolated')));
    assert.equal(ensureUserConfig({ cwd: sb.proj, env: sb.env, home: sb.home, plugin: '1.8.0' }).created, false);
    assert.equal(existsSync(sb.env.CS_USER_CONFIG), false);
    rmSync(join(sb.home, 'proj', PROJECT_FILE));
    ensureUserConfig({ cwd: sb.proj, env: sb.env, home: sb.home, plugin: '1.8.0' });
    assert.equal(existsSync(join(sb.proj, PROJECT_FILE)), false);
    assert.equal(existsSync(join(sb.home, 'proj', PROJECT_FILE)), false);
  } finally { sb.done(); }
});

test('a user file that cannot be written is reported, not fatal', () => {
  const sb = sandbox();
  try {
    const blocker = join(sb.root, 'not-a-dir');
    writeFileSync(blocker, '');
    const env = { CS_USER_CONFIG: join(blocker, 'chrome-shared.config.json') };
    const r = ensureUserConfig({ cwd: sb.proj, env, home: sb.home, plugin: '1.8.0' });
    assert.equal(r.created, false);
    assert.ok(r.error);
    assert.equal(loadConfig({ cwd: sb.proj, env, home: sb.home, plugin: '1.8.0' }).settings.window.mode, 'off');
  } finally { sb.done(); }
});

test('CLI: check with no config writes the user file once, with the plugin version', () => {
  const sb = sandbox();
  try {
    const env = { ...process.env, ...sb.env, HOME: sb.home, CLAUDE_CODE_SESSION_ID: '', CLAUDE_PID: '' };
    let r = spawnSync(process.execPath, [CLI, '--json'], { cwd: sb.proj, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).created, sb.env.CS_USER_CONFIG);
    assert.equal(JSON.parse(readFileSync(sb.env.CS_USER_CONFIG, 'utf8')).chrome_shared_version, pluginVersion());
    r = spawnSync(process.execPath, [CLI, '--json'], { cwd: sb.proj, env, encoding: 'utf8' });
    assert.equal(JSON.parse(r.stdout).created, null);
    assert.equal(existsSync(join(sb.proj, PROJECT_FILE)), false);
  } finally { sb.done(); }
});

const HOOK = fileURLToPath(new URL('../hooks/subagent-context', import.meta.url));
const WINDOW = fileURLToPath(new URL('../bin/chrome-shared-window', import.meta.url));

/** Run the SubagentStart hook as Claude Code does: JSON on stdin, the sandbox's user file. */
function runHook(sb, { cwd = sb.proj, projectDir = '', stdin } = {}) {
  const env = { ...process.env, ...sb.env, HOME: sb.home, CLAUDE_PROJECT_DIR: projectDir };
  const input = stdin ?? JSON.stringify({ session_id: 'x', hook_event_name: 'SubagentStart', agent_type: 'Explore', cwd });
  return spawnSync(process.execPath, [HOOK], { input, env, encoding: 'utf8', cwd: sb.root });
}

test('anchorsEnabled: only shared and isolated', () => {
  assert.equal(anchorsEnabled({ window: { mode: 'off' } }), false);
  assert.equal(anchorsEnabled({ window: { mode: 'shared' } }), true);
  assert.equal(anchorsEnabled({ window: { mode: 'isolated' } }), true);
  assert.equal(anchorsEnabled(undefined), false);
  assert.equal(checkConfig(ok('off')).errors.length, 0);
});

test('hook: silent with no config — and writes none', () => {
  const sb = sandbox();
  try {
    const r = runHook(sb);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '');
    assert.equal(existsSync(sb.env.CS_USER_CONFIG), false);
  } finally { sb.done(); }
});

test('hook: silent with anchors off, speaks with shared or isolated', () => {
  const sb = sandbox();
  try {
    writeFileSync(sb.env.CS_USER_CONFIG, JSON.stringify(ok('off')));
    assert.equal(runHook(sb).stdout, '');
    for (const mode of ['shared', 'isolated']) {
      writeFileSync(sb.env.CS_USER_CONFIG, JSON.stringify(ok(mode)));
      const r = runHook(sb);
      assert.equal(r.status, 0);
      const out = JSON.parse(r.stdout);
      assert.equal(out.hookSpecificOutput.hookEventName, 'SubagentStart');
      assert.match(out.hookSpecificOutput.additionalContext, /you are a subagent.*chrome-shared anchor/s);
    }
  } finally { sb.done(); }
});

test('hook: the project file wins, found from the cwd on stdin or the project directory', () => {
  const sb = sandbox();
  try {
    writeFileSync(sb.env.CS_USER_CONFIG, JSON.stringify(ok('shared')));
    writeFileSync(join(sb.home, 'proj', PROJECT_FILE), JSON.stringify(ok('off')));
    assert.equal(runHook(sb).stdout, '', 'project off over user shared');
    writeFileSync(sb.env.CS_USER_CONFIG, JSON.stringify(ok('off')));
    writeFileSync(join(sb.home, 'proj', PROJECT_FILE), JSON.stringify(ok('isolated')));
    assert.notEqual(runHook(sb).stdout, '', 'project isolated over user off');
    // cwd outside the project: the project directory (CLAUDE_PROJECT_DIR) is looked at next.
    const elsewhere = join(sb.root, 'elsewhere');
    mkdirSync(elsewhere);
    assert.notEqual(runHook(sb, { cwd: elsewhere, projectDir: join(sb.home, 'proj') }).stdout, '');
    assert.equal(runHook(sb, { cwd: elsewhere }).stdout, '');
  } finally { sb.done(); }
});

test('hook: silent on a broken config, broken input or a wrong mode — and exits 0', () => {
  const sb = sandbox();
  try {
    writeFileSync(sb.env.CS_USER_CONFIG, JSON.stringify(ok('shared')));
    writeFileSync(join(sb.proj, PROJECT_FILE), '{ not json');
    let r = runHook(sb);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '', 'any config error → silent, even with a good user file');
    rmSync(join(sb.proj, PROJECT_FILE));
    writeFileSync(sb.env.CS_USER_CONFIG, JSON.stringify(ok('incognito')));
    r = runHook(sb);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    writeFileSync(sb.env.CS_USER_CONFIG, '[]');
    assert.equal(runHook(sb).stdout, '');
    writeFileSync(sb.env.CS_USER_CONFIG, JSON.stringify(ok('shared')));
    r = runHook(sb, { stdin: 'not json at all' });
    assert.equal(r.status, 0);
  } finally { sb.done(); }
});

test('chrome-shared-window open with anchors off: refuses before touching the browser', () => {
  const sb = sandbox();
  try {
    const env = { ...process.env, ...sb.env, HOME: sb.home, CLAUDE_CODE_SESSION_ID: '11112222-aaaa-bbbb-cccc-ddddeeeeffff',
      CLAUDE_PID: '', CS_CHROME_PORT: '1', CS_PROXY_PORT: '1' };
    const r = spawnSync(process.execPath, [WINDOW, 'open'], { cwd: sb.proj, env, encoding: 'utf8' });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /anchored session windows are off/);
    assert.match(r.stderr, /no config yet — wrote/);
    assert.equal(JSON.parse(readFileSync(sb.env.CS_USER_CONFIG, 'utf8')).window.mode, 'off');
  } finally { sb.done(); }
});

test('chrome-shared-window open --owner works with anchors off: no refusal, it goes on to the browser', () => {
  const sb = sandbox();
  try {
    writeFileSync(sb.env.CS_USER_CONFIG, JSON.stringify(ok('off')));
    const env = { ...process.env, ...sb.env, HOME: sb.home, CLAUDE_CODE_SESSION_ID: '11112222-aaaa-bbbb-cccc-ddddeeeeffff',
      CLAUDE_PID: '', CS_CHROME_PORT: '1', CS_PROXY_PORT: '1' };
    const r = spawnSync(process.execPath, [WINDOW, 'open', '--owner', 'crek', '--role', 'work', '--scope', 'browser'], { cwd: sb.proj, env, encoding: 'utf8' });
    assert.equal(r.status, 1, r.stderr);
    assert.doesNotMatch(r.stderr, /anchored session windows are off/);
    assert.match(r.stderr, /did not answer \(ports 1\)/, 'only the ports it was told — never 9226 or 9227');
    for (const [args, msg] of [
      [['open', '--owner', 'crek'], /needs --role/],
      [['open', '--owner', 'Crek', '--role', 'work'], /not an owner name/],
      [['open', '--owner', 'session', '--role', 'work'], /not an owner name/],
      [['open', '--owner', 'crek', '--role', 'work', '--new'], /--new is for a session/],
      [['open', '--role', 'work'], /go with open --owner/],
      [['open', '--owner', 'crek', '--role', 'work', '--scope', 'world'], /--scope is session or browser/],
      [['close', '--anchor', 'crek-work', '--if-empty', '--keep', '3'], /--if-empty goes with close/],
      [['tab', '--anchor', 'crek-work', '--url', 'javascript:alert(1)'], /refusing/],
      [['tabs', '--anchor', 'crek-work', '--url', 'https://a.example/'], /takes no --url/],
    ]) {
      const u = spawnSync(process.execPath, [WINDOW, ...args], { cwd: sb.proj, env, encoding: 'utf8' });
      assert.equal(u.status, 2, `${args.join(' ')}: ${u.stderr}`);
      assert.match(u.stderr, msg, args.join(' '));
    }
  } finally { sb.done(); }
});

test('anchors.foreign: good entries pass; every kind of problem is an error', () => {
  const f = (foreign) => checkConfig({ ...ok('off', '1.9.0'), anchors: { foreign } }, { plugin: '1.9.0' });
  assert.deepEqual(f([{ owner: 'myapp', url_contains: 'myapp-anchor.html', id_param: 'win' }, { owner: 'other', url_contains: '/other/anchor' }]).errors, []);
  assert.deepEqual(DEFAULTS.anchors.foreign, []);
  for (const [entries, msg] of [
    [{ owner: 'myapp' }, /expected a list/],
    [[{ owner: 'session', url_contains: 'abc.html' }], /owner/],
    [[{ owner: 'My-App', url_contains: 'abc.html' }], /owner/],
    [[{ owner: 'myapp', url_contains: 'ab' }], /url_contains/],
    [[{ owner: 'myapp', url_contains: 'chrome-shared-anchor.html' }], /chrome-shared's own/],
    [[{ owner: 'myapp', url_contains: 'abc.html', id_param: 'a b' }], /id_param/],
    [[{ owner: 'myapp', url_contains: 'abc.html', colour: 'red' }], /colour is not a field/],
    [[{ owner: 'myapp', url_contains: 'abc.html' }, { owner: 'myapp', url_contains: 'def.html' }], /collide/],
  ]) assert.match(f(entries).errors.join(), msg, JSON.stringify(entries));
  assert.match(checkConfig({ ...ok('off'), anchors: { other: 1 } }).warnings.join(), /anchors.other is not a field/);
});

test('anchors.foreign: the user\'s and the project\'s lists add up; the same owner and id_param — the project wins', () => {
  const sb = sandbox();
  try {
    writeFileSync(sb.env.CS_USER_CONFIG, JSON.stringify({ ...ok('off', '1.9.0'), anchors: { foreign: [
      { owner: 'myapp', url_contains: 'old-anchor.html', id_param: 'win' }, { owner: 'tool', url_contains: 'tool-anchor.html' }] } }));
    const none = loadConfig({ cwd: sb.proj, env: sb.env, home: sb.home, plugin: '1.9.0' });
    assert.equal(none.settings.anchors.foreign.length, 2);
    assert.equal(none.origin['anchors.foreign'], 'user');
    writeFileSync(join(sb.home, 'proj', PROJECT_FILE), JSON.stringify({ ...ok('shared', '1.9.0'), anchors: { foreign: [
      { owner: 'myapp', url_contains: 'myapp-anchor.html', id_param: 'win' }, { owner: 'third', url_contains: 'third.html', id_param: 'w' }] } }));
    const c = loadConfig({ cwd: sb.proj, env: sb.env, home: sb.home, plugin: '1.9.0' });
    assert.deepEqual(c.settings.anchors.foreign.map((e) => `${e.owner}:${e.url_contains}`), ['tool:tool-anchor.html', 'myapp:myapp-anchor.html', 'third:third.html']);
    assert.equal(c.origin['anchors.foreign'], 'project');
    assert.equal(c.settings.window.mode, 'shared');
  } finally { sb.done(); }
});

test('the schema describes anchors.foreign as the checks do', () => {
  const s = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
  const f = s.properties.anchors.properties.foreign;
  assert.equal(f.maxItems, 20);
  assert.deepEqual(Object.keys(f.items.properties).sort(), ['id_param', 'owner', 'url_contains']);
  assert.deepEqual(f.items.required, ['owner', 'url_contains']);
  assert.deepEqual([f.items.properties.url_contains.minLength, f.items.properties.url_contains.maxLength], [3, 200]);
});

test('a new user file looks like a migrated one: the same sections and values; a project file holds only window.mode', () => {
  const fresh = JSON.parse(newConfig('off', '1.10.0', { full: true }));
  const old = { version: 1, chrome_shared_version: '1.7.0' };
  const plan = migrationPlan(old, { plugin: '1.10.0' });
  const migrated = structuredClone(old);
  for (const a of plan.add) {
    const keys = a.path.split('.');
    let o = migrated;
    for (const k of keys.slice(0, -1)) o = (o[k] ??= {});
    o[keys.at(-1)] = a.value;
  }
  for (const k of ['window', 'anchors', 'experimental']) assert.deepEqual(fresh[k], migrated[k], k);
  assert.deepEqual(checkConfig(fresh, { plugin: '1.10.0' }), { errors: [], warnings: [], notes: [] });
  // The defaults it writes are the plugin's: the effective settings are those of no file at all.
  const sb = sandbox();
  try {
    writeFileSync(sb.env.CS_USER_CONFIG, newConfig('off', '1.10.0', { full: true }));
    assert.deepEqual(loadConfig({ cwd: sb.proj, env: sb.env, home: sb.home, plugin: '1.10.0' }).settings, DEFAULTS);
  } finally { sb.done(); }
  assert.deepEqual(Object.keys(JSON.parse(newConfig('shared', '1.10.0'))), ['$schema', 'version', 'chrome_shared_version', 'window']);
});

test('the tests did not write the real user file', () => {
  assert.equal(existsSync(REAL_USER_FILE), REAL_USER_FILE_EXISTED);
});

const icon = (o) => ({ version: 1, chrome_shared_version: '1.9.0', experimental: { window_icon: o } });

test('experimental.window_icon: off by default; good values pass, bad ones are errors', () => {
  assert.equal(DEFAULTS.experimental.window_icon.enabled, false);
  assert.deepEqual(DEFAULTS.experimental.window_icon.session_name, { words: 1, max_chars: 5 });
  const good = icon({ enabled: true, source: 'text', text: ['CREK', 'Zażółćgęśl'], session_name: { words: 3, max_chars: 30 }, directory: { max_chars: 1 } });
  assert.deepEqual(checkConfig(good, { plugin: '1.9.0' }), { errors: [], warnings: [], notes: [] });
  const bad = (o) => checkConfig(icon(o)).errors.join(' | ');
  assert.match(bad({ enabled: 'yes' }), /enabled is "yes" — expected true or false/);
  assert.match(bad({ source: 'title' }), /source is "title"/);
  assert.match(bad({ session_name: { words: 0 } }), /words is 0/);
  assert.match(bad({ session_name: { words: 4 } }), /words is 4/);
  assert.match(bad({ session_name: { max_chars: 1.5 } }), /max_chars is 1.5/);
  assert.match(bad({ directory: { max_chars: 31 } }), /directory.max_chars is 31/);
  assert.match(bad({ text: [] }), /text is \[\]/);
  assert.match(bad({ text: ['a', 'b', 'c', 'd'] }), /1–3 lines/);
  assert.match(bad({ text: ['ABCDEFGHIJK'] }), /each 1–10 characters/);
  assert.match(bad({ text: ['  '] }), /each 1–10/);
  assert.match(bad({ text: 'CREK' }), /a list of strings/);
  assert.match(checkConfig(icon({ colour: 'red' })).warnings.join(), /experimental.window_icon.colour is not a field/);
  assert.match(checkConfig({ ...icon({}), experimental: { other: {} } }).warnings.join(), /experimental.other is not a field/);
  assert.match(checkConfig({ ...icon({}), experimental: [] }).errors.join(), /experimental must be an object/);
  assert.match(checkConfig(icon({ source: 'text' })).notes.join(), /sets no experimental.window_icon.text/);
});

test('experimental.window_icon merges leaf by leaf: user file, then project file', () => {
  const sb = sandbox();
  try {
    const { env, home, proj } = sb;
    writeFileSync(env.CS_USER_CONFIG, JSON.stringify({ ...icon({ enabled: true, session_name: { words: 2, max_chars: 12 } }), window: { mode: 'shared' } }));
    let c = loadConfig({ cwd: proj, env, home, plugin: '1.9.0' });
    assert.deepEqual(c.settings.experimental.window_icon,
      { enabled: true, source: 'session_name', session_name: { words: 2, max_chars: 12 }, directory: { max_chars: 10 }, text: null });
    assert.equal(c.origin['experimental.window_icon.enabled'], 'user');
    assert.equal(c.origin['experimental.window_icon.session_name.words'], 'user');
    assert.equal(c.origin['experimental.window_icon.source'], 'default');
    // The project sets only the source and the text: the rest stays from the user file.
    writeFileSync(join(home, 'proj', PROJECT_FILE), JSON.stringify(icon({ source: 'text', text: [' CREK '] })));
    c = loadConfig({ cwd: proj, env, home, plugin: '1.9.0' });
    assert.equal(c.settings.experimental.window_icon.enabled, true);
    assert.equal(c.settings.experimental.window_icon.source, 'text');
    assert.deepEqual(c.settings.experimental.window_icon.text, ['CREK']);
    assert.equal(c.settings.experimental.window_icon.session_name.max_chars, 12);
    assert.equal(c.origin['experimental.window_icon.text'], 'project');
    assert.equal(c.settings.window.mode, 'shared');
    // A project that turns it off.
    writeFileSync(join(home, 'proj', PROJECT_FILE), JSON.stringify(icon({ enabled: false })));
    assert.equal(loadConfig({ cwd: proj, env, home, plugin: '1.9.0' }).settings.experimental.window_icon.enabled, false);
    // The defaults are not changed by a load.
    assert.equal(DEFAULTS.experimental.window_icon.enabled, false);
  } finally { sb.done(); }
});

const desk = (o) => ({ version: 1, chrome_shared_version: '1.9.0', experimental: { window_desktop: o } });

test('experimental.window_desktop: off by default; a number or a name; bad values are errors', () => {
  assert.deepEqual(DEFAULTS.experimental.window_desktop, { enabled: false, desktop: null, if_missing: 'stay' });
  for (const good of [{ enabled: true, desktop: 15 }, { enabled: true, desktop: 'Pulpit 15', if_missing: 'last' }, { desktop: 1 }, { desktop: 100 }, { desktop: 'Ąę' },
    { desktop: 'last' }, { desktop: 'last-1' }, { desktop: 'Last - 99' }]) {
    assert.deepEqual(checkConfig(desk(good), { plugin: '1.9.0' }), { errors: [], warnings: [], notes: [] }, JSON.stringify(good));
  }
  const bad = (o) => checkConfig(desk(o)).errors.join(' | ');
  assert.match(bad({ enabled: 1 }), /window_desktop.enabled is 1 — expected true or false/);
  for (const v of [0, 101, 2.5, -1, '', '   ', null, true, [15]]) {
    assert.match(bad({ desktop: v }), /desktop is .* — expected a desktop number 1–100 \(1 = the first\), "last", "last-N" or a desktop name/, JSON.stringify(v));
  }
  assert.match(bad({ desktop: 'x'.repeat(61) }), /desktop name/);
  assert.match(bad({ desktop: 'last-0' }), /"last-N" needs N 1–99/);
  assert.match(bad({ desktop: 'last-100' }), /"last-N" needs N 1–99/);
  assert.match(bad({ if_missing: 'create' }), /if_missing is "create" — expected one of "stay", "last"/);
  assert.match(checkConfig(desk({ screen: 2 })).warnings.join(), /experimental.window_desktop.screen is not a field/);
  assert.match(checkConfig(desk({ enabled: true })).notes.join(), /sets no experimental.window_desktop.desktop/);
});

test('experimental.window_desktop merges leaf by leaf, independent of window.mode and window_icon', () => {
  const sb = sandbox();
  try {
    const { env, home, proj } = sb;
    writeFileSync(env.CS_USER_CONFIG, JSON.stringify({ ...desk({ enabled: true, desktop: 15 }), window: { mode: 'off' } }));
    let c = loadConfig({ cwd: proj, env, home, plugin: '1.9.0' });
    assert.deepEqual(c.settings.experimental.window_desktop, { enabled: true, desktop: 15, if_missing: 'stay' });
    assert.equal(c.settings.experimental.window_icon.enabled, false);
    assert.equal(c.settings.window.mode, 'off');
    assert.deepEqual([c.origin['experimental.window_desktop.desktop'], c.origin['experimental.window_desktop.if_missing']], ['user', 'default']);
    // The project changes only the desktop (a name, trimmed): enabled stays from the user file.
    writeFileSync(join(home, 'proj', PROJECT_FILE), JSON.stringify(desk({ desktop: ' Gry ' })));
    c = loadConfig({ cwd: proj, env, home, plugin: '1.9.0' });
    assert.deepEqual(c.settings.experimental.window_desktop, { enabled: true, desktop: 'Gry', if_missing: 'stay' });
    assert.equal(c.origin['experimental.window_desktop.desktop'], 'project');
    // A project that turns it off for itself.
    writeFileSync(join(home, 'proj', PROJECT_FILE), JSON.stringify(desk({ enabled: false })));
    assert.equal(loadConfig({ cwd: proj, env, home, plugin: '1.9.0' }).settings.experimental.window_desktop.enabled, false);
    assert.equal(DEFAULTS.experimental.window_desktop.enabled, false);
  } finally { sb.done(); }
});

test('the schema describes window_desktop as the checks do', () => {
  const s = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
  const d = s.properties.experimental.properties.window_desktop.properties;
  assert.deepEqual(d.if_missing.enum, DESKTOP_IF_MISSING);
  assert.deepEqual(d.desktop.oneOf.map((o) => o.type), ['integer', 'string']);
  assert.deepEqual([d.desktop.oneOf[0].minimum, d.desktop.oneOf[0].maximum, d.desktop.oneOf[1].maxLength], [...DESKTOP_LIMITS.number, DESKTOP_LIMITS.name_chars]);
});
