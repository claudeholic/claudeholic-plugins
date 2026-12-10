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
 * the chrome-shared profile (its own, not the user's everyday Chrome) with the logins made in it;
 * "isolated" — the same in a browser context of its own, without any logins.
 *
 * anchors.foreign (1.9.0): the anchor pages of other programs to be treated as window anchors
 * (compatibility with a program that keeps anchors of its own): chrome-shared-window finds such a
 * window, lists it and opens tabs in it, and an agent given its id (`chrome-shared anchor: <owner>-<id>`)
 * works there; opening and closing that window stays with its owner. The lists of the two files add
 * up (the same owner and id_param in both: the project's entry). Programs that order their windows
 * here (`chrome-shared-window open --owner …`) need no entry.
 *
 * experimental.window_icon (1.9.0, EXPERIMENTAL, off by default): a taskbar icon of its own for each
 * anchored window — the Chrome logo with a short text (from the session's name, the directory's
 * name or the config); see lib/cs-window-icon.mjs. Its fields merge leaf by leaf like the rest
 * (experimental.window_icon.text, a list of lines, counts as one value).
 *
 * experimental.window_desktop (1.9.0, EXPERIMENTAL, off by default): a session window is moved to
 * one virtual desktop (workspace) when it opens — by its number (1 = the first, as the desktop's
 * own switcher counts), "last" / "last-N" (counted back from the number of desktops) or its name; see lib/cs-window-desktop.mjs. Independent of window.mode
 * and of window_icon; merges leaf by leaf the same way.
 *
 * When there is no config at all (neither file), the commands that read it (chrome-shared-window
 * open, chrome-shared-config) first write the USER file with the defaults and the plugin's version
 * (ensureUserConfig), so that the user has a file to look at and edit. The project file is never
 * created automatically.
 *
 * A USER file written for an older chrome-shared is brought up to the plugin's version once, by
 * chrome-shared-window (every command) and chrome-shared-config before they read it: the settings
 * added since then are written with their defaults (off), the user's values are kept, a backup is
 * made (lib/cs-migrate.mjs, assets/migrations.json). The project file is never migrated.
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
// Experimental window icon (1.9.0, off by default): where the text on the icon comes from.
export const ICON_SOURCES = ['session_name', 'directory', 'text'];
export const ICON_LIMITS = Object.freeze({ words: [1, 3], max_chars: [1, 30], lines: 3, line_chars: 10 });
// Experimental window desktop (1.9.0, off by default): a desktop number (1 = the first), "last", "last-N" or a name.
export const DESKTOP_LIMITS = Object.freeze({ number: [1, 100], name_chars: 60 });
// What to do when the desktop asked for is not there: leave the window where it opened, or use the last desktop.
export const DESKTOP_IF_MISSING = ['stay', 'last'];
export const DEFAULTS = Object.freeze({
  window: Object.freeze({ mode: 'off' }),
  anchors: Object.freeze({ foreign: Object.freeze([]) }),
  experimental: Object.freeze({
    window_icon: Object.freeze({
      enabled: false,
      source: 'session_name',
      session_name: Object.freeze({ words: 1, max_chars: 5 }),
      directory: Object.freeze({ max_chars: 10 }),
      text: null,
    }),
    window_desktop: Object.freeze({
      enabled: false,
      desktop: null,
      if_missing: 'stay',
    }),
  }),
});

/** Number of characters as the user sees them (code points: "ą" is one). */
export const charCount = (s) => Array.from(String(s)).length;

const isInt = (v, [lo, hi]) => Number.isInteger(v) && v >= lo && v <= hi;
/**
 * Every setting (a leaf of the format), by its dotted path: the check of one value (null when it is
 * fine, else what is expected). The objects on the way to a leaf are listed in OBJECTS with their
 * fields, so that an unknown field is reported. Merging is leaf by leaf: a project file that sets
 * only experimental.window_icon.enabled changes only that.
 */
const LEAVES = {
  'window.mode': (v) => (MODES.includes(v) ? null : `expected one of ${MODES.map((m) => `"${m}"`).join(', ')}`),
  'anchors.foreign': (v) => { const p = checkForeign(v); return p.length ? p.join('; ') : null; },
  'experimental.window_icon.enabled': (v) => (typeof v === 'boolean' ? null : 'expected true or false'),
  'experimental.window_icon.source': (v) => (ICON_SOURCES.includes(v) ? null : `expected one of ${ICON_SOURCES.map((m) => `"${m}"`).join(', ')}`),
  'experimental.window_icon.session_name.words': (v) => (isInt(v, ICON_LIMITS.words) ? null : `expected a whole number ${ICON_LIMITS.words.join('–')}`),
  'experimental.window_icon.session_name.max_chars': (v) => (isInt(v, ICON_LIMITS.max_chars) ? null : `expected a whole number ${ICON_LIMITS.max_chars.join('–')}`),
  'experimental.window_icon.directory.max_chars': (v) => (isInt(v, ICON_LIMITS.max_chars) ? null : `expected a whole number ${ICON_LIMITS.max_chars.join('–')}`),
  'experimental.window_icon.text': (v) => {
    const what = `expected 1–${ICON_LIMITS.lines} lines (a list of strings), each 1–${ICON_LIMITS.line_chars} characters`;
    if (!Array.isArray(v) || v.length < 1 || v.length > ICON_LIMITS.lines) return what;
    return v.every((l) => typeof l === 'string' && l.trim() && charCount(l.trim()) <= ICON_LIMITS.line_chars) ? null : what;
  },
  'experimental.window_desktop.enabled': (v) => (typeof v === 'boolean' ? null : 'expected true or false'),
  'experimental.window_desktop.desktop': (v) => {
    if (isInt(v, DESKTOP_LIMITS.number)) return null;
    const back = typeof v === 'string' ? /^last\s*-\s*(\d+)$/i.exec(v.trim()) : null;
    if (back && !isInt(Number(back[1]), [1, DESKTOP_LIMITS.number[1] - 1])) {
      return `"last-N" needs N ${1}–${DESKTOP_LIMITS.number[1] - 1} ("last" is the last desktop, "last-1" the one before it)`;
    }
    if (typeof v === 'string' && v.trim() && charCount(v.trim()) <= DESKTOP_LIMITS.name_chars) return null;
    return `expected a desktop number ${DESKTOP_LIMITS.number.join('–')} (1 = the first), "last", "last-N" or a desktop name (a string of 1–${DESKTOP_LIMITS.name_chars} characters)`;
  },
  'experimental.window_desktop.if_missing': (v) => (DESKTOP_IF_MISSING.includes(v) ? null : `expected one of ${DESKTOP_IF_MISSING.map((m) => `"${m}"`).join(', ')}`),
};
const OBJECTS = {
  '': ['$schema', 'version', 'chrome_shared_version', 'window', 'anchors', 'experimental'],
  window: ['mode'],
  anchors: ['foreign'],
  experimental: ['window_icon', 'window_desktop'],
  'experimental.window_icon': ['enabled', 'source', 'session_name', 'directory', 'text'],
  'experimental.window_icon.session_name': ['words', 'max_chars'],
  'experimental.window_icon.directory': ['max_chars'],
  'experimental.window_desktop': ['enabled', 'desktop', 'if_missing'],
};
export const SETTING_PATHS = Object.keys(LEAVES);

/**
 * anchors.foreign (1.9.0): the anchor pages of other programs that chrome-shared should treat as
 * window anchors — each {owner, url_contains, id_param?}. A page whose URL contains `url_contains`
 * is the anchor of a window of `owner`; its id is `<owner>-<the value of id_param>` (no id_param:
 * one window, id `<owner>`). Problems of the list, one line each; [] when it is fine.
 */
export const FOREIGN_FIELDS = ['owner', 'url_contains', 'id_param'];
export const FOREIGN_LIMITS = Object.freeze({ entries: 20, url_contains: [3, 200], id_param: 40 });
export function checkForeign(v) {
  if (!Array.isArray(v)) return ['expected a list of {owner, url_contains, id_param}'];
  const out = [];
  if (v.length > FOREIGN_LIMITS.entries) out.push(`at most ${FOREIGN_LIMITS.entries} entries`);
  const seen = new Set();
  v.forEach((e, i) => {
    const at = `[${i}]`;
    if (!e || typeof e !== 'object' || Array.isArray(e)) { out.push(`${at} must be an object`); return; }
    for (const k of Object.keys(e)) if (!FOREIGN_FIELDS.includes(k)) out.push(`${at}.${k} is not a field (owner, url_contains, id_param)`);
    if (typeof e.owner !== 'string' || !/^[a-z][a-z0-9]{1,23}$/.test(e.owner) || e.owner === 'session') {
      out.push(`${at}.owner is ${JSON.stringify(e.owner)} — expected 2–24 lowercase letters and digits, starting with a letter, not "session"`);
    }
    const [lo, hi] = FOREIGN_LIMITS.url_contains;
    if (typeof e.url_contains !== 'string' || e.url_contains.length < lo || e.url_contains.length > hi) {
      out.push(`${at}.url_contains is ${JSON.stringify(e.url_contains)} — expected a piece of the anchor page's URL, ${lo}–${hi} characters`);
    } else if (e.url_contains.includes('chrome-shared-anchor.html')) {
      out.push(`${at}.url_contains matches chrome-shared's own anchor page — those are recognized already`);
    }
    if (e.id_param !== undefined && (typeof e.id_param !== 'string' || !new RegExp(`^[A-Za-z0-9_-]{1,${FOREIGN_LIMITS.id_param}}$`).test(e.id_param))) {
      out.push(`${at}.id_param is ${JSON.stringify(e.id_param)} — expected the name of a query parameter (letters, digits, - and _)`);
    }
    const key = `${e.owner}|${e.id_param ?? ''}`;
    if (typeof e.owner === 'string' && seen.has(key)) out.push(`${at}: another entry has the same owner${e.id_param ? ' and id_param' : ''} — their ids would collide`);
    seen.add(key);
  });
  return out;
}

const getPath = (obj, path) => path.split('.').reduce((o, k) => (o && typeof o === 'object' && !Array.isArray(o) ? o[k] : undefined), obj);
function setPath(obj, path, value) {
  const keys = path.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) o = o[k];
  o[keys.at(-1)] = value;
}
/** A deep, mutable copy of the defaults. */
export function defaultSettings() { return JSON.parse(JSON.stringify(DEFAULTS)); }

/** Are anchored session windows on in these settings? */
export function anchorsEnabled(settings) {
  return ANCHOR_MODES.includes(settings?.window?.mode);
}
export const SCHEMA_URL = 'https://raw.githubusercontent.com/claudeholic/claudeholic-plugins/master/plugins/chrome-shared/assets/chrome-shared.schema.json';

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const SCHEMA_PATH = join(PLUGIN_ROOT, 'assets', 'chrome-shared.schema.json');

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
export function checkConfig(cfg, { plugin = null, level = 'user' } = {}) {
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
    else if (c < 0) {
      notes.push(`written for chrome-shared ${cfg.chrome_shared_version}; the plugin is ${plugin}`
        + (level === 'project'
          ? ` — a project file sets only the fields it overrides, so nothing is missing (newer settings come from the user file or the defaults); set chrome_shared_version to "${plugin}" when convenient`
          : ` — chrome-shared-window and chrome-shared-config bring the user file up to date by themselves (new settings added, off; your values kept)`));
    }
  }
  if (cfg.$schema !== undefined && typeof cfg.$schema !== 'string') errors.push('$schema must be a string');
  for (const [path, fields] of Object.entries(OBJECTS)) {
    const o = path ? getPath(cfg, path) : cfg;
    if (o === undefined) continue;
    if (!o || typeof o !== 'object' || Array.isArray(o)) { errors.push(`${path} must be an object`); continue; }
    for (const k of Object.keys(o)) {
      if (!fields.includes(k)) warnings.push(`${path ? `${path}.` : ''}${k} is not a field of the format${path ? '' : ' (chrome-shared.schema.json)'} — it is ignored`);
    }
  }
  for (const [path, check] of Object.entries(LEAVES)) {
    const v = getPath(cfg, path);
    if (v === undefined) continue;
    const problem = check(v);
    if (problem) errors.push(`${path} is ${JSON.stringify(v)} — ${problem}`);
  }
  // The text source without a text of its own to show: say so here, not when a window opens.
  const icon = getPath(cfg, 'experimental.window_icon');
  if (icon && icon.source === 'text' && icon.text === undefined) {
    notes.push('experimental.window_icon.source is "text" but this file sets no experimental.window_icon.text — it must come from the other file');
  }
  const desk = getPath(cfg, 'experimental.window_desktop');
  if (desk && desk.enabled === true && desk.desktop === undefined) {
    notes.push('experimental.window_desktop.enabled is true but this file sets no experimental.window_desktop.desktop — it must come from the other file');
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
  Object.assign(src, checkConfig(src.data, { plugin, level }), { data: src.data });
  return src;
}

/**
 * The effective configuration and where each value came from.
 * Returns {settings: {window: {mode}, experimental: {window_icon: {...}, window_desktop: {...}}},
 *          origin: {'<dotted path>': 'default'|'user'|'project'|'flag'} for every setting,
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
  const settings = defaultSettings();
  const origin = Object.fromEntries(SETTING_PATHS.map((p) => [p, 'default']));
  const errors = [];
  for (const src of [user, project]) {
    if (!src.exists) continue;
    if (src.errors.length) { errors.push(...src.errors.map((e) => `${src.level} config ${src.path}: ${e}`)); continue; }
    for (const p of SETTING_PATHS) {
      const v = getPath(src.data, p);
      if (v === undefined) continue;
      if (p === 'anchors.foreign') {
        // Declarations add up: the project's entries join the user's; the same owner and id_param
        // in both files — the project's entry wins.
        const key = (e) => `${e.owner}|${e.id_param ?? ''}`;
        const mine = new Set(v.map(key));
        settings.anchors.foreign = [...settings.anchors.foreign.filter((e) => !mine.has(key(e))), ...v.map((e) => ({ ...e }))];
        origin[p] = src.level;
        continue;
      }
      setPath(settings, p, Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x.trim() : x)) : typeof v === 'string' ? v.trim() : v);
      origin[p] = src.level;
    }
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
    writeFileSync(path, newConfig(DEFAULTS.window.mode, plugin, { full: true }), { flag: 'wx' });
    return { created: true, path, error: null };
  } catch (err) {
    // EEXIST: another session wrote it a moment ago — fine.
    return { created: false, path, error: err.code === 'EEXIST' ? null : err.message };
  }
}

/**
 * Every section a user file gets, with the plugin's defaults (off): the `add` steps of every version
 * in assets/migrations.json — the same a migrated file gets, so that a new file and an updated one
 * look alike and every setting is there to see and change. Fields whose default is "not set" (null)
 * are left out, as in a migration.
 */
export function fullSections(migrationsPath = join(PLUGIN_ROOT, 'assets', 'migrations.json')) {
  const out = {};
  const m = JSON.parse(readFileSync(migrationsPath, 'utf8'));
  for (const v of m.versions ?? []) {
    for (const step of v.steps ?? []) {
      if (step.kind !== 'add' || getPath(out, step.path) !== undefined) continue;
      const keys = step.path.split('.');
      let o = out;
      for (const k of keys.slice(0, -1)) o = (o[k] ??= {});
      o[keys.at(-1)] = JSON.parse(JSON.stringify(step.value));
    }
  }
  return out;
}

/**
 * A new config file's content for `mode`. `full` (the user file — written on first use, or by
 * chrome-shared-config init --user): every section with its default, as after a migration. A
 * project file (init --project) holds only window.mode: it overrides just the fields it sets, so a
 * section copied there with its defaults would turn off what the user file turned on.
 */
export function newConfig(mode, plugin, { full = false } = {}) {
  const sections = full ? fullSections() : {};
  const cfg = { $schema: SCHEMA_URL, version: CONFIG_VERSION, chrome_shared_version: plugin, ...sections, window: { ...(sections.window ?? {}), mode } };
  // A stable order: window first, then the rest as the migrations add them.
  const { window: win, ...rest } = cfg;
  const { $schema, version, chrome_shared_version, ...others } = rest;
  return `${JSON.stringify({ $schema, version, chrome_shared_version, window: win, ...others }, null, 2)}\n`;
}
