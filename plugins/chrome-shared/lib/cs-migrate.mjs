// SPDX-License-Identifier: GPL-3.0-only
/**
 * cs-migrate — brings the USER config (~/.claude/chrome-shared.config.json) up to the plugin's
 * version, once, after an update (modelled on CREK's crek-migrations.mjs).
 *
 * Claude Code runs nothing when a plugin is updated, so the file carries the plugin version it was
 * written for (chrome_shared_version) and the plugin ships assets/migrations.json: per version, the
 * settings it added (kind "add", with the plugin's default — off) and notes (kind "info").
 * migrateUserConfig, called by chrome-shared-window (every command) and chrome-shared-config
 * (check) before they read the config, takes the steps of every version after chrome_shared_version
 * up to the plugin's:
 *
 *   - a setting the file lacks is added with its default value — the effective settings stay the
 *     same, the user just sees the new sections; a setting the file has is never touched (whatever
 *     its value, window.mode included);
 *   - chrome_shared_version is set to the plugin's version;
 *   - the text changes as little as possible: new members are inserted before the closing brace of
 *     their object in the file's own indentation, the version's value is replaced in place; only
 *     when that cannot be done is the file rewritten (2-space JSON, the same key order);
 *   - before the write, a backup: <config dir>/chrome-shared-backups/chrome-shared.config.json.
 *     <old version>.<YYYYMMDD-HHMM>, file 0600, directory 0700, the newest KEEP_BACKUPS kept;
 *   - two sessions at once: a lock file next to the config (<file>.migrating, created exclusively;
 *     one older than LOCK_STALE_MS is taken over), the file re-read under the lock, written to a
 *     temporary file and renamed over the old one (atomic); a file changed meanwhile is left alone.
 *
 * Not migrated: a file that is missing, not valid JSON, or has errors (checkConfig — reported as
 * before), one written for this or a newer version, and the project file (it overrides only the
 * fields it sets; chrome-shared-config notes its old version).
 */
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync,
  renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { checkConfig, compareVersions, pluginVersion, userConfigPath } from './cs-config.mjs';

export const MIGRATIONS_PATH = fileURLToPath(new URL('../assets/migrations.json', import.meta.url));
export const KINDS = ['add', 'info'];
export const CONDITIONS = ['present', 'absent', 'in'];
export const KEEP_BACKUPS = 10;
export const LOCK_STALE_MS = 30_000;
export const BACKUP_DIR = 'chrome-shared-backups';

export function loadMigrations(path = MIGRATIONS_PATH) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const getPath = (obj, path) => path.split('.').reduce((o, k) => (isObj(o) ? o[k] : undefined), obj);

/** A `when` condition of migrations.json against a parsed config. */
export function holds(cond, cfg) {
  if (!cond) return true;
  const [op, arg] = Object.entries(cond)[0] ?? [];
  switch (op) {
    case 'present': return getPath(cfg, arg) !== undefined;
    case 'absent': return getPath(cfg, arg) === undefined;
    case 'in': return arg.values.includes(getPath(cfg, arg.path));
    default: throw new Error(`unknown condition ${op}`);
  }
}

/** Problems in migrations.json itself (the tests run it): [] when the file is sound. */
export function migrationsProblems(m) {
  const out = [];
  if (m?.format !== 1) out.push('format must be 1');
  if (!Array.isArray(m?.versions)) return [...out, 'versions must be an array'];
  let prev = null;
  for (const v of m.versions) {
    if (!/^\d+\.\d+\.\d+$/.test(String(v.version))) out.push(`version ${v.version}: not x.y.z`);
    else if (prev && compareVersions(prev, v.version) >= 0) out.push(`version ${v.version}: versions must be in ascending order`);
    prev = v.version;
    const ids = new Set();
    for (const [i, s] of (v.steps ?? []).entries()) {
      const at = `${v.version}.steps[${i}] (${s.id})`;
      if (!s.id || ids.has(s.id)) out.push(`${at}: id missing or repeated`);
      ids.add(s.id);
      if (!KINDS.includes(s.kind)) out.push(`${at}: kind ${s.kind}`);
      if (s.kind === 'add') {
        if (typeof s.path !== 'string' || !/^[a-z_]+(\.[a-z_]+)*$/.test(s.path)) out.push(`${at}: path must be dotted field names`);
        if (s.value === undefined) out.push(`${at}: an add needs its value`);
        if (typeof s.title !== 'string' || !s.title) out.push(`${at}: title missing`);
      }
      if (s.kind === 'info' && (typeof s.text !== 'string' || !s.text)) out.push(`${at}: text missing`);
      if (s.when !== undefined) {
        const keys = isObj(s.when) ? Object.keys(s.when) : [];
        if (keys.length !== 1 || !CONDITIONS.includes(keys[0])) out.push(`${at}: when must be one of ${CONDITIONS.join(', ')}`);
      }
    }
  }
  return out;
}

/**
 * What a migration of this parsed config would do: {from, to, pending, add: [{version, id, path,
 * value, title}], kept: [{version, id, path}], info: [{version, id, text}]}. `kept` — settings the
 * file has already (left as they are). Pure: nothing is read or written.
 */
export function migrationPlan(cfg, { plugin = pluginVersion(), migrations = loadMigrations() } = {}) {
  const from = typeof cfg?.chrome_shared_version === 'string' ? cfg.chrome_shared_version : null;
  const pending = from === null || compareVersions(from, plugin) < 0;
  const plan = { from, to: plugin, pending, add: [], kept: [], info: [] };
  if (!pending) return plan;
  const after = structuredClone(cfg);
  for (const v of migrations.versions ?? []) {
    if ((from !== null && compareVersions(v.version, from) <= 0) || compareVersions(v.version, plugin) > 0) continue;
    for (const s of v.steps ?? []) {
      if (s.when && !holds(s.when, cfg)) continue;
      if (s.kind === 'info') plan.info.push({ version: v.version, id: s.id, text: s.text });
      else if (s.kind === 'add') {
        if (getPath(after, s.path) !== undefined) { plan.kept.push({ version: v.version, id: s.id, path: s.path }); continue; }
        setDeep(after, s.path, structuredClone(s.value));
        plan.add.push({ version: v.version, id: s.id, path: s.path, value: s.value, title: s.title });
      }
    }
  }
  return plan;
}

function setDeep(obj, path, value) {
  const keys = path.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) {
    if (o[k] === undefined) o[k] = {};
    o = o[k];
  }
  o[keys.at(-1)] = value;
}

// ---------------------------------------------------------------- the smallest change of the text

/**
 * The objects of a JSON text (valid JSON only) by dotted path ('' — the root): {open, close,
 * members: [{key, keyStart, valueStart, valueEnd}]} with offsets into the text. Objects inside
 * arrays are not listed (no setting lives there).
 */
export function scanJson(text) {
  const objects = new Map();
  let i = 0;
  const ws = () => { while (i < text.length && /\s/.test(text[i])) i++; };
  const str = () => {
    const s = i++;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i++;
    return JSON.parse(text.slice(s, i));
  };
  const value = (path) => {
    ws();
    const c = text[i];
    if (c === '{') {
      const o = { open: i, close: -1, members: [] };
      if (path !== null && !objects.has(path)) objects.set(path, o);
      i++; ws();
      if (text[i] === '}') { o.close = i++; return; }
      for (;;) {
        ws();
        const keyStart = i;
        const key = str();
        ws(); i++; ws(); // the colon
        const valueStart = i;
        value(path === null ? null : path ? `${path}.${key}` : key);
        o.members.push({ key, keyStart, valueStart, valueEnd: i });
        ws();
        if (text[i] === ',') { i++; continue; }
        o.close = i++;
        return;
      }
    }
    if (c === '[') {
      i++; ws();
      if (text[i] === ']') { i++; return; }
      for (;;) {
        value(null); ws();
        if (text[i] === ',') { i++; continue; }
        i++;
        return;
      }
    }
    if (c === '"') { str(); return; }
    while (i < text.length && !/[\s,\]}]/.test(text[i])) i++;
  };
  value('');
  return objects;
}

/** The whitespace before `pos` on its line, or null when something else stands there. */
function lineIndent(text, pos) {
  const start = text.lastIndexOf('\n', pos - 1) + 1;
  const pre = text.slice(start, pos);
  return /^[ \t]*$/.test(pre) ? pre : null;
}

/** One level of indentation in this file (that of the root's first member; 2 spaces by default). */
function indentUnit(text, root) {
  const first = root?.members[0];
  const ind = first ? lineIndent(text, first.keyStart) : null;
  return ind ? ind : '  ';
}

/**
 * Insert `"key": value` into the object at `objPath` — after the member `afterKey`, or after its
 * last member (null) — in the file's own layout. Returns the new text.
 */
export function insertMember(text, objPath, key, value, afterKey = null) {
  const objects = scanJson(text);
  const o = objects.get(objPath);
  if (!o) throw new Error(`no object ${objPath || '(root)'} in the text`);
  const unit = indentUnit(text, objects.get(''));
  const k = JSON.stringify(key);
  const anchor = afterKey === null ? o.members.at(-1) : o.members.find((m) => m.key === afterKey);
  if (afterKey !== null && !anchor) throw new Error(`no member ${afterKey} in ${objPath || '(root)'}`);
  const multiline = text.slice(o.open, o.close).includes('\n');
  if (anchor && !multiline) {
    // An object on one line ({ "mode": "off" }): the new member on the same line.
    return `${text.slice(0, anchor.valueEnd)}, ${k}: ${JSON.stringify(value)}${text.slice(anchor.valueEnd)}`;
  }
  if (anchor) {
    const ind = lineIndent(text, anchor.keyStart) ?? `${lineIndent(text, o.close) ?? ''}${unit}`;
    const v = JSON.stringify(value, null, unit).replace(/\n/g, `\n${ind}`);
    return `${text.slice(0, anchor.valueEnd)},\n${ind}${k}: ${v}${text.slice(anchor.valueEnd)}`;
  }
  // An empty object: opened onto lines of its own, indented one level below its own line.
  const lineStart = text.lastIndexOf('\n', o.open - 1) + 1;
  const base = /^[ \t]*/.exec(text.slice(lineStart))[0];
  const v = JSON.stringify(value, null, unit).replace(/\n/g, `\n${base}${unit}`);
  return `${text.slice(0, o.open + 1)}\n${base}${unit}${k}: ${v}\n${base}${text.slice(o.close)}`;
}

/** Replace the value of the root's member `key` (in place). */
function replaceRootValue(text, key, value) {
  const m = scanJson(text).get('').members.findLast((x) => x.key === key);
  return `${text.slice(0, m.valueStart)}${JSON.stringify(value)}${text.slice(m.valueEnd)}`;
}

/**
 * The text of the config with the plan applied: each added setting inserted into the deepest object
 * of its path the file has (the missing ones created around it), chrome_shared_version set to the
 * plan's version (replaced in place, or added after "version"). The result is checked against the
 * expected object; when the in-place edit does not give it, the file is rewritten whole
 * ({rewritten: true}). Returns {text, rewritten}.
 */
export function applyPlan(text, plan) {
  const before = JSON.parse(text);
  const expected = structuredClone(before);
  let out = text;
  for (const a of plan.add) {
    setDeep(expected, a.path, structuredClone(a.value));
    // The deepest object of the path that is in the text already, and what goes into it.
    const keys = a.path.split('.');
    const objects = scanJson(out);
    let depth = keys.length - 1;
    while (depth > 0 && !objects.has(keys.slice(0, depth).join('.'))) depth--;
    let value = structuredClone(a.value);
    for (let d = keys.length - 1; d > depth; d--) value = { [keys[d]]: value };
    try { out = insertMember(out, keys.slice(0, depth).join('.'), keys[depth], value); } catch { out = null; break; }
  }
  expected.chrome_shared_version = plan.to;
  if (out !== null) {
    try {
      const root = scanJson(out).get('');
      out = root.members.some((m) => m.key === 'chrome_shared_version')
        ? replaceRootValue(out, 'chrome_shared_version', plan.to)
        : insertMember(out, '', 'chrome_shared_version', plan.to, root.members.some((m) => m.key === 'version') ? 'version' : null);
    } catch { out = null; }
  }
  let ok = false;
  try { ok = out !== null && isDeepStrictEqual(JSON.parse(out), expected); } catch { ok = false; }
  if (ok) return { text: out, rewritten: false };
  const unit = (() => { try { return indentUnit(text, scanJson(text).get('')); } catch { return '  '; } })();
  return { text: `${JSON.stringify(expected, null, unit)}\n`, rewritten: true };
}

// ---------------------------------------------------------------- backup, lock, the write

/**
 * Copy the config to <its dir>/chrome-shared-backups/<name>.<version or unknown>.<YYYYMMDD-HHMM>
 * (a -2, -3 … suffix when that exists), file 0600, directory 0700; keeps the newest KEEP_BACKUPS.
 */
export function backupConfig(path, version, { now = new Date() } = {}) {
  const dir = join(dirname(path), BACKUP_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* not ours */ }
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}-${p2(now.getHours())}${p2(now.getMinutes())}`;
  const name = basename(path);
  let to = join(dir, `${name}.${version ?? 'unknown'}.${stamp}`);
  for (let i = 2; existsSync(to); i++) to = join(dir, `${name}.${version ?? 'unknown'}.${stamp}-${i}`);
  copyFileSync(path, to);
  chmodSync(to, 0o600);
  const mine = readdirSync(dir).filter((f) => f.startsWith(`${name}.`))
    .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t || b.f.localeCompare(a.f));
  for (const { f } of mine.slice(KEEP_BACKUPS)) { try { unlinkSync(join(dir, f)); } catch { /* gone */ } }
  return to;
}

function takeLock(lock, now) {
  try { closeSync(openSync(lock, 'wx', 0o600)); return true; } catch (err) { if (err.code !== 'EEXIST') throw err; }
  // Held by another session — unless it is stale (a migration takes milliseconds).
  try {
    if (now - statSync(lock).mtimeMs < LOCK_STALE_MS) return false;
    unlinkSync(lock);
  } catch { /* gone meanwhile: try once more */ }
  try { closeSync(openSync(lock, 'wx', 0o600)); return true; } catch { return false; }
}

/**
 * Migrate the user file if it was written for an older chrome-shared. Returns {status, path, ...}:
 *   'none'      — nothing to do (no file, up to date, or newer than the plugin);
 *   'invalid'   — not valid JSON or has errors: left alone (loadConfig reports it);
 *   'busy'      — another session holds the lock (it migrates);
 *   'changed'   — the file changed while it was read: left alone (the next run migrates);
 *   'migrated'  — {from, to, added: [{version, path, title}], kept, info, backup, rewritten};
 *   'error'     — {error}: the file could not be backed up or written (it is as it was).
 */
export function migrateUserConfig({ env = process.env, plugin = undefined, migrations = undefined, now = new Date() } = {}) {
  let path = userConfigPath(env);
  if (!existsSync(path)) return { status: 'none', path };
  try { path = realpathSync(path); } catch { /* use the path as given */ }
  plugin ??= pluginVersion();
  const read = () => {
    const text = readFileSync(path, 'utf8');
    let cfg;
    try { cfg = JSON.parse(text); } catch { return { text, cfg: null, invalid: true }; }
    return { text, cfg, invalid: checkConfig(cfg, { plugin }).errors.length > 0 };
  };
  let cur;
  try { cur = read(); } catch (err) { return { status: 'error', path, error: err.message }; }
  if (cur.invalid) return { status: 'invalid', path };
  // The common case — up to date — without reading migrations.json.
  if (typeof cur.cfg.chrome_shared_version === 'string' && compareVersions(cur.cfg.chrome_shared_version, plugin) >= 0) return { status: 'none', path };
  migrations ??= loadMigrations();
  if (!migrationPlan(cur.cfg, { plugin, migrations }).pending) return { status: 'none', path };

  const lock = `${path}.migrating`;
  let locked;
  try { locked = takeLock(lock, Date.now()); } catch (err) { return { status: 'error', path, error: `lock ${lock}: ${err.message}` }; }
  if (!locked) return { status: 'busy', path };
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    // Under the lock: read again — another session may have migrated it a moment ago.
    cur = read();
    if (cur.invalid) return { status: 'invalid', path };
    const plan = migrationPlan(cur.cfg, { plugin, migrations });
    if (!plan.pending) return { status: 'none', path };
    const { text, rewritten } = applyPlan(cur.text, plan);
    const after = JSON.parse(text);
    if (checkConfig(after, { plugin }).errors.length) return { status: 'error', path, error: 'the migrated file would not be valid — left as it was' };
    const backup = backupConfig(path, plan.from, { now });
    const mode = statSync(path).mode & 0o777;
    writeFileSync(tmp, text, { mode });
    chmodSync(tmp, mode);
    // A change by the user (an editor) between the read and now must not be lost.
    if (readFileSync(path, 'utf8') !== cur.text) { unlinkSync(tmp); return { status: 'changed', path }; }
    renameSync(tmp, path);
    return {
      status: 'migrated', path, from: plan.from, to: plan.to, backup, rewritten,
      added: plan.add.map(({ version, path: p, title }) => ({ version, path: p, title })), kept: plan.kept, info: plan.info,
    };
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* not written */ }
    return { status: 'error', path, error: err.message };
  } finally {
    try { unlinkSync(lock); } catch { /* gone */ }
  }
}

/** The lines to show the user for a result of migrateUserConfig ([] when there is nothing to say). */
export function migrationReport(r) {
  if (r.status === 'error') return [`warning: could not bring ${r.path} up to date (${r.error}) — it is used as it is`];
  if (r.status !== 'migrated') return [];
  const lines = [`updated ${r.path} from chrome-shared ${r.from ?? '(no version)'} to ${r.to} (backup: ${r.backup})`];
  if (r.added.length) {
    lines.push('  added, with the default values (nothing changes until you edit them):');
    for (const a of r.added) lines.push(`    + ${a.title} [${a.version}]`);
  } else lines.push('  nothing to add (the file has every setting already) — only chrome_shared_version changed');
  for (const n of r.info) lines.push(`  note: ${n.text}`);
  lines.push('  your own values were not changed');
  if (r.rewritten) lines.push('  (the file was rewritten whole: its layout could not be kept)');
  return lines;
}
