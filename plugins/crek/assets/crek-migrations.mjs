// SPDX-License-Identifier: GPL-3.0-only
/**
 * crek-migrations — what a user has to do when the plugin is newer than their config.
 *
 * Claude Code runs nothing when a plugin is installed or updated, so the config carries the CREK
 * version it was last brought up to (`crek_version`; none — a config from before 1.13.0) and the
 * plugin ships assets/migrations.json: per version, every step a user has to take — a config field
 * changed or removed, a setting to decide (with the bootstrap interview's question, i18n
 * question.*), an operation on the database or the http-api server, a one-time proposal.
 * crek-config-check.mjs lists the steps of every version after crek_version up to the plugin's,
 * each with a status:
 *
 *   done  — its done_when condition holds in this config (checked here, nothing else is read);
 *   todo  — it does not;
 *   check — the script cannot tell (a database or a server step): the user confirms;
 *   n/a   — its `when` condition says it does not apply to this config.
 *
 * The skills then go through the steps with the user and finish with --mark-migrated, which sets
 * crek_version to the plugin's version. Pure functions only (the config-check prints).
 */
import { readFileSync, copyFileSync, mkdirSync, chmodSync, existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_PATH = join(HERE, 'migrations.json');
export const KINDS = ['config', 'decision', 'database', 'server', 'one_time', 'info'];
export const CONDITIONS = ['absent', 'present', 'equals', 'in', 'any_item_has', 'none_matches', 'inventory_current', 'db_has_posting', 'all', 'any', 'not'];
/** How many backups of one file are kept (the oldest go). */
export const KEEP_BACKUPS = 10;

export function pluginVersion() {
  return JSON.parse(readFileSync(join(HERE, '..', '.claude-plugin', 'plugin.json'), 'utf8')).version;
}

export function loadMigrations(path = MIGRATIONS_PATH) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** -1 / 0 / 1 for two x.y.z versions; a missing one (null) is older than any. */
export function compareVersions(a, b) {
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0) ? -1 : 1;
  return 0;
}

/** Every value at a dotted path; "*" stands for every item of an array (or value of an object). */
export function valuesAt(cfg, path) {
  let cur = [cfg];
  for (const part of String(path).split('.')) {
    const next = [];
    for (const v of cur) {
      if (v === null || v === undefined || typeof v !== 'object') continue;
      if (part === '*') next.push(...(Array.isArray(v) ? v : Object.values(v)));
      else if (part in v) next.push(v[part]);
    }
    cur = next;
  }
  return cur.filter((v) => v !== undefined);
}

/** A condition of migrations.json against a config. ctx.inventoryCurrent: true / false / null. */
export function holds(cond, cfg, ctx = {}) {
  if (!cond || typeof cond !== 'object') return true;
  const [op, arg] = Object.entries(cond)[0] ?? [];
  switch (op) {
    case 'absent': return valuesAt(cfg, arg).every((v) => v === null);
    case 'present': return valuesAt(cfg, arg).some((v) => v !== null && v !== '');
    case 'equals': return valuesAt(cfg, arg.path).some((v) => v === arg.value);
    case 'in': return valuesAt(cfg, arg.path).some((v) => arg.values.includes(v));
    case 'any_item_has': return valuesAt(cfg, arg.path).some((v) => Array.isArray(v) && v.some((x) => x && typeof x === 'object' && arg.key in x));
    case 'none_matches': {
      const re = new RegExp(arg.regex, 'i');
      return !valuesAt(cfg, arg.path).some((v) => typeof v === 'string' && re.test(v));
    }
    case 'inventory_current': return ctx.inventoryCurrent === true;
    case 'db_has_posting': return ctx.dbHasPosting === true;
    case 'all': return arg.every((c) => holds(c, cfg, ctx));
    case 'any': return arg.some((c) => holds(c, cfg, ctx));
    case 'not': return !holds(arg, cfg, ctx);
    default: throw new Error(`unknown condition ${op}`);
  }
}

/**
 * The upgrade of one config: {config_version, plugin_version, pending, steps}. `steps` are every
 * step of the versions after crek_version up to the plugin's, with `version` and `status`;
 * `pending` — the config is older than the plugin (or has no crek_version).
 */
export function upgradePlan(cfg, { plugin = pluginVersion(), migrations = loadMigrations(), inventoryCurrent = null, dbHasPosting = null } = {}) {
  const from = typeof cfg?.crek_version === 'string' && cfg.crek_version.trim() ? cfg.crek_version.trim() : null;
  const pending = compareVersions(from, plugin) < 0;
  const steps = [];
  if (pending) {
    const versions = [...(migrations.versions ?? [])]
      .filter((v) => compareVersions(v.version, from) > 0 && compareVersions(v.version, plugin) <= 0)
      .sort((a, b) => compareVersions(a.version, b.version));
    for (const v of versions) {
      for (const s of v.steps) {
        let status;
        if (s.when && !holds(s.when, cfg, { inventoryCurrent, dbHasPosting })) status = 'n/a';
        else if (s.done_when && JSON.stringify(s.done_when).includes('db_has_posting') && dbHasPosting == null) status = 'check';
        else if (s.done_when) status = holds(s.done_when, cfg, { inventoryCurrent, dbHasPosting }) ? 'done' : 'todo';
        else if (s.kind === 'info') status = 'info';
        else status = 'check';
        steps.push({ version: v.version, ...s, status });
      }
    }
  }
  return { config_version: from, plugin_version: plugin, pending, newer_config: compareVersions(from, plugin) > 0, steps };
}

/** Problems in migrations.json itself (the tests run it): [] when the file is sound. */
export function migrationsProblems(m, { i18n = null } = {}) {
  const out = [];
  if (m?.format !== 1) out.push('format must be 1');
  if (!Array.isArray(m?.versions)) return [...out, 'versions must be an array'];
  const ids = new Set();
  const checkCond = (c, at) => {
    if (c === undefined) return;
    if (!c || typeof c !== 'object' || Object.keys(c).length !== 1) { out.push(`${at}: a condition is an object with one key`); return; }
    const [op, arg] = Object.entries(c)[0];
    if (!CONDITIONS.includes(op)) out.push(`${at}: unknown condition ${op}`);
    if (['all', 'any'].includes(op)) (Array.isArray(arg) ? arg : []).forEach((x, i) => checkCond(x, `${at}.${op}[${i}]`));
    if (op === 'not') checkCond(arg, `${at}.not`);
    if (op === 'none_matches') { try { new RegExp(arg.regex); } catch { out.push(`${at}: bad regex`); } }
  };
  for (const v of m.versions) {
    if (!/^\d+\.\d+\.\d+$/.test(String(v.version))) out.push(`version ${v.version}: not x.y.z`);
    for (const [i, s] of (v.steps ?? []).entries()) {
      const at = `${v.version}.steps[${i}] (${s.id})`;
      if (!s.id || ids.has(`${v.version}/${s.id}`)) out.push(`${at}: id missing or repeated`);
      ids.add(`${v.version}/${s.id}`);
      if (!KINDS.includes(s.kind)) out.push(`${at}: kind ${s.kind}`);
      if (typeof s.required !== 'boolean') out.push(`${at}: required must be true or false`);
      for (const f of ['title', 'do']) {
        if (!s[f]?.en || !s[f]?.pl) out.push(`${at}: ${f} needs en and pl`);
      }
      if (s.kind === 'decision') {
        if (!s.question) out.push(`${at}: a decision needs its question (an i18n key)`);
        else if (i18n && !(i18n.en?.[s.question] && i18n.pl?.[s.question])) out.push(`${at}: ${s.question} is not in i18n.json (en and pl)`);
      }
      if (['database', 'server', 'one_time'].includes(s.kind) && !s.command && !s.do) out.push(`${at}: needs a command or what to do`);
      checkCond(s.when, `${at}.when`);
      checkCond(s.done_when, `${at}.done_when`);
    }
  }
  return out;
}

/**
 * Back up the config (and a sqlite database file) before an upgrade changes anything:
 * <config dir>/tmp/crek-backups/<name>.<crek_version or pre-1.13.0>.<YYYYMMDD-HHMM>, files 0600 (the
 * config holds passwords), the directory 0700. Returns the paths written. A MySQL or http-api
 * database is not copied here: its steps say how to back it up.
 */
export function backup(configPath, cfg, { now = new Date() } = {}) {
  const dir = join(dirname(resolve(configPath)), 'tmp', 'crek-backups');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* not ours */ }
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}-${p2(now.getHours())}${p2(now.getMinutes())}`;
  const ver = typeof cfg?.crek_version === 'string' && cfg.crek_version ? cfg.crek_version : 'pre-1.13.0';
  const target = (file) => {
    let p = join(dir, `${basename(file)}.${ver}.${stamp}`);
    for (let i = 2; existsSync(p); i++) p = join(dir, `${basename(file)}.${ver}.${stamp}-${i}`);
    return p;
  };
  const copy = (from) => { const to = target(from); copyFileSync(from, to); chmodSync(to, 0o600); return to; };
  const out = [copy(configPath)];
  if (cfg?.db?.backend === 'sqlite' && cfg.db.path_or_url) {
    const db = resolve(dirname(resolve(configPath)), cfg.db.path_or_url);
    if (existsSync(db)) {
      // A consistent copy even while another session writes: VACUUM INTO (node:sqlite, in a child
      // process so this module loads without it); a plain copy of the file and its -wal / -shm
      // only when that cannot run.
      const to = target(db);
      const r = spawnSync(process.execPath, ['--no-warnings', '-e',
        "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1],{readOnly:true});d.exec('VACUUM INTO '+JSON.stringify(process.argv[2]).replace(/^\"|\"$/g,\"'\"));d.close()",
        db, to], { encoding: 'utf8' });
      if (r.status === 0 && existsSync(to)) { chmodSync(to, 0o600); out.push(to); }
      else {
        out.push(copy(db));
        for (const ext of ['-wal', '-shm']) if (existsSync(db + ext)) out.push(copy(db + ext));
      }
    }
  }
  prune(dir, [configPath, cfg?.db?.backend === 'sqlite' && cfg.db.path_or_url ? cfg.db.path_or_url : null].filter(Boolean).map((f) => basename(f)));
  return out;
}

/** Keep the newest KEEP_BACKUPS files of `dir` starting with `prefix` (other scripts' backups too). */
export function pruneBackups(dir, prefix) {
  let names;
  try { names = readdirSync(dir).filter((f) => f.startsWith(prefix)); } catch { return; }
  const mine = names.map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t || b.f.localeCompare(a.f));
  for (const { f } of mine.slice(KEEP_BACKUPS)) { try { unlinkSync(join(dir, f)); } catch { /* gone */ } }
}

/** Keep the newest KEEP_BACKUPS backups of each file (they hold passwords: no endless pile). */
function prune(dir, names) {
  for (const name of names) {
    for (const ext of ['', '-wal', '-shm']) {
      const mine = readdirSync(dir).filter((f) => f.startsWith(`${name}${ext}.`) && (ext || !/-(wal|shm)\./.test(f.slice(name.length))))
        .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
      for (const { f } of mine.slice(KEEP_BACKUPS)) { try { unlinkSync(join(dir, f)); } catch { /* gone */ } }
    }
  }
}

/** Whether the sqlite database of a config has the posting_text column: true / false / null (cannot tell). */
export function sqliteHasPosting(configPath, cfg) {
  if (cfg?.db?.backend !== 'sqlite' || !cfg.db.path_or_url) return null;
  const db = resolve(dirname(resolve(configPath)), cfg.db.path_or_url);
  if (!existsSync(db)) return null;
  const r = spawnSync(process.execPath, ['--no-warnings', '-e',
    "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1],{readOnly:true});process.stdout.write(String(d.prepare('PRAGMA table_info(jobs)').all().some((c)=>c.name==='posting_text')));d.close()", db],
  { encoding: 'utf8', timeout: 10000 });
  return r.status === 0 ? r.stdout.trim() === 'true' : null;
}

/** The config's text with crek_version set — the smallest change: the value replaced, or the field
 *  added right after "version" (or at the top). */
export function withVersion(text, version) {
  const out = withVersionText(text, version);
  // Only the top level counts: a nested "version" or "crek_version" must not take the field.
  const ok = (t) => { try { const o = JSON.parse(t); return o && o.crek_version === version; } catch { return false; } };
  if (ok(out)) return out;
  const top = text.replace(/^\s*\{/, (b) => `${b}\n  "crek_version": ${JSON.stringify(version)},`);
  let cleaned = top;
  try {
    const o = JSON.parse(text);
    if (o && typeof o === 'object' && 'crek_version' in o) {
      // the top-level field exists but was not where the line-based edit looked: rewrite the file
      cleaned = `${JSON.stringify({ ...o, crek_version: version }, null, 2)}\n`;
    }
  } catch { /* the caller checks the result */ }
  if (ok(cleaned)) return cleaned;
  throw new Error('could not set crek_version at the top level of the config');
}

function withVersionText(text, version) {
  const v = JSON.stringify(version);
  if (/"crek_version"\s*:\s*"[^"]*"/.test(text)) return text.replace(/("crek_version"\s*:\s*)"[^"]*"/, `$1${v}`);
  const m = /^([ \t]*)"version"\s*:\s*\d+\s*,?/m.exec(text);
  if (m) {
    const line = m[0].endsWith(',') ? m[0] : `${m[0]},`;
    return text.replace(m[0], `${line}\n${m[1]}"crek_version": ${v}${m[0].endsWith(',') ? ',' : ''}`);
  }
  return text.replace(/^\s*\{/, (b) => `${b}\n  "crek_version": ${v},`);
}
