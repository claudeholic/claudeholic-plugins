// SPDX-License-Identifier: GPL-3.0-only
/**
 * cs-config — chrome-shared's configuration: how a session's browser window works.
 *
 * Two files, the same format (assets/chrome-shared.schema.json):
 *
 *   - the USER file    ~/.claude/chrome-shared.config.json  (env CS_USER_CONFIG overrides the path)
 *                      — the user's default for every project;
 *   - the PROJECT file chrome-shared.config.json in the project — the nearest one found walking up
 *                      from the working directory (the home directory itself and anything above it
 *                      are not a project and are not searched), then from the session's directory.
 *
 * The effective setting is built field by field: the plugin's defaults, then every field the user
 * file sets, then every field the project file sets (a project file that sets only window.mode
 * changes only that). A flag on the command line (--shared / --isolated) wins over both files.
 *
 * Defaults when no file sets a field: window.mode = "off" — no anchored windows; the browser is
 * used as before 1.8.0 (1.8.1: anchors are opt-in). "shared" — one anchored window per session in
 * the shared, signed-in profile; "isolated" — the same in a browser context of its own.
 *
 * When there is no config at all (neither file), the commands that read it (chrome-shared-window
 * open, chrome-shared-config) first write the USER file with the defaults and the plugin's version
 * (ensureUserConfig), so that the user has a file to look at and edit. The project file is never
 * created automatically.
 *
 * Hand-written checks against the schema (no JSON Schema validator: the plugin needs no packages).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CONFIG_VERSION = 1;
export const PROJECT_FILE = 'chrome-shared.config.json';
// off — no anchored windows: the browser is used as before 1.8.0 (an isolatedContext per session,
// logged-in pages in the shared main window). shared / isolated — anchored session windows.
export const MODES = ['off', 'shared', 'isolated'];
export const ANCHOR_MODES = ['shared', 'isolated'];
export const DEFAULTS = Object.freeze({ window: Object.freeze({ mode: 'off' }) });

/** Are anchored session windows on in these settings? */
export function anchorsEnabled(settings) {
  return ANCHOR_MODES.includes(settings?.window?.mode);
}
export const SCHEMA_URL = 'https://raw.githubusercontent.com/claudeholic/claudeholic-plugins/master/plugins/chrome-shared/assets/chrome-shared.schema.json';

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const SCHEMA_PATH = join(PLUGIN_ROOT, 'assets', 'chrome-shared.schema.json');

const TOP_FIELDS = ['$schema', 'version', 'chrome_shared_version', 'window'];
const WINDOW_FIELDS = ['mode'];
const SEMVER = /^\d+\.\d+\.\d+$/;

/** The plugin's own version (.claude-plugin/plugin.json). */
export function pluginVersion(root = PLUGIN_ROOT) {
  return JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')).version;
}

export function userConfigPath(env = process.env) {
  return env.CS_USER_CONFIG ?? join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'chrome-shared.config.json');
}

/** -1, 0, 1 for two x.y.z versions. */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0) ? -1 : 1;
  return 0;
}

/**
 * The nearest project file walking up from each start directory in turn; null when there is none.
 * The home directory and its ancestors are not searched (they are not a project).
 */
export function findProjectConfig(starts, { home = homedir() } = {}) {
  const stop = resolve(home);
  for (const start of starts.filter(Boolean)) {
    let dir = resolve(start);
    // Outside the home directory: walk to the root. Inside it: stop below it.
    const insideHome = dir === stop || dir.startsWith(stop + sep);
    for (;;) {
      if (insideHome && (dir === stop || !dir.startsWith(stop + sep))) break;
      const p = join(dir, PROJECT_FILE);
      if (existsSync(p)) return p;
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  return null;
}

/** Problems of one parsed config file: {errors, warnings, notes}. */
export function checkConfig(cfg, { plugin = null } = {}) {
  const errors = [];
  const warnings = [];
  const notes = [];
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    errors.push('the file must hold a JSON object');
    return { errors, warnings, notes };
  }
  if (cfg.version === undefined) errors.push(`version is missing — set "version": ${CONFIG_VERSION}`);
  else if (cfg.version !== CONFIG_VERSION) {
    errors.push(`version is ${JSON.stringify(cfg.version)} — this plugin reads format version ${CONFIG_VERSION}`
      + (typeof cfg.version === 'number' && cfg.version > CONFIG_VERSION ? ' (the file is for a newer chrome-shared: update the plugin)' : ''));
  }
  if (cfg.chrome_shared_version === undefined) {
    warnings.push('chrome_shared_version is missing — set it to the plugin version the file was written for'
      + (plugin ? ` ("${plugin}")` : ''));
  } else if (typeof cfg.chrome_shared_version !== 'string' || !SEMVER.test(cfg.chrome_shared_version)) {
    errors.push(`chrome_shared_version is ${JSON.stringify(cfg.chrome_shared_version)} — expected a version such as "1.8.0"`);
  } else if (plugin && SEMVER.test(plugin)) {
    const c = compareVersions(cfg.chrome_shared_version, plugin);
    if (c > 0) warnings.push(`chrome_shared_version ${cfg.chrome_shared_version} is newer than this plugin (${plugin}) — update the plugin`);
    else if (c < 0) notes.push(`written for chrome-shared ${cfg.chrome_shared_version}; the plugin is ${plugin} (no changes to the format since then — set chrome_shared_version to "${plugin}" when convenient)`);
  }
  if (cfg.$schema !== undefined && typeof cfg.$schema !== 'string') errors.push('$schema must be a string');
  for (const k of Object.keys(cfg)) if (!TOP_FIELDS.includes(k)) warnings.push(`${k} is not a field of the format (chrome-shared.schema.json) — it is ignored`);
  if (cfg.window !== undefined) {
    if (!cfg.window || typeof cfg.window !== 'object' || Array.isArray(cfg.window)) errors.push('window must be an object');
    else {
      for (const k of Object.keys(cfg.window)) if (!WINDOW_FIELDS.includes(k)) warnings.push(`window.${k} is not a field of the format — it is ignored`);
      if (cfg.window.mode !== undefined && !MODES.includes(cfg.window.mode)) {
        errors.push(`window.mode is ${JSON.stringify(cfg.window.mode)} — expected one of ${MODES.map((m) => `"${m}"`).join(', ')}`);
      }
    }
  }
  return { errors, warnings, notes };
}

function readFile(level, path, plugin) {
  const src = { level, path, exists: existsSync(path), errors: [], warnings: [], notes: [], data: null };
  if (!src.exists) return src;
  try {
    src.data = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    src.errors.push(`not valid JSON — ${err.message}`);
    return src;
  }
  Object.assign(src, checkConfig(src.data, { plugin }), { data: src.data });
  return src;
}

/**
 * The effective configuration and where each value came from.
 * Returns {settings: {window: {mode}}, origin: {'window.mode': 'default'|'user'|'project'|'flag'},
 *          sources: [user, project], errors: [...]} — errors from either file (the files are not
 * used at all while they have errors: a broken file is reported, not half-applied).
 */
export function loadConfig({ cwd = process.cwd(), sessionCwd = null, env = process.env, home = homedir(),
  projectPath = undefined, plugin = undefined, flags = {} } = {}) {
  plugin ??= (() => { try { return pluginVersion(); } catch { return null; } })();
  const user = readFile('user', userConfigPath(env), plugin);
  const pPath = projectPath === undefined ? findProjectConfig([cwd, sessionCwd], { home }) : projectPath;
  const project = pPath ? readFile('project', resolve(pPath), plugin)
    : { level: 'project', path: null, exists: false, errors: [], warnings: [], notes: [], data: null };
  const settings = { window: { ...DEFAULTS.window } };
  const origin = { 'window.mode': 'default' };
  const errors = [];
  for (const src of [user, project]) {
    if (!src.exists) continue;
    if (src.errors.length) { errors.push(...src.errors.map((e) => `${src.level} config ${src.path}: ${e}`)); continue; }
    if (src.data?.window?.mode !== undefined) { settings.window.mode = src.data.window.mode; origin['window.mode'] = src.level; }
  }
  if (flags.mode) { settings.window.mode = flags.mode; origin['window.mode'] = 'flag'; }
  return { settings, origin, sources: [user, project], errors, plugin };
}

/**
 * No config at all (no user file, no project file) → write the user file with the defaults and
 * the plugin's version. Returns {created, path, error}; a file that cannot be written is reported,
 * not fatal (the defaults apply). Never overwrites: the file is created exclusively.
 */
export function ensureUserConfig({ cwd = process.cwd(), sessionCwd = null, env = process.env, home = homedir(),
  plugin = undefined } = {}) {
  const path = userConfigPath(env);
  if (existsSync(path) || findProjectConfig([cwd, sessionCwd], { home })) return { created: false, path, error: null };
  plugin ??= pluginVersion();
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch (err) {
    return { created: false, path, error: err.message };
  }
  try {
    writeFileSync(path, newConfig(DEFAULTS.window.mode, plugin), { flag: 'wx' });
    return { created: true, path, error: null };
  } catch (err) {
    // EEXIST: another session wrote it a moment ago — fine.
    return { created: false, path, error: err.code === 'EEXIST' ? null : err.message };
  }
}

/** A new config file's content for `mode` (chrome-shared-config init). */
export function newConfig(mode, plugin) {
  return `${JSON.stringify({ $schema: SCHEMA_URL, version: CONFIG_VERSION, chrome_shared_version: plugin, window: { mode } }, null, 2)}\n`;
}
