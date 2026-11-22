#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
/**
 * crek-cv-master — the master CV and the document the candidate actually edits.
 *
 *   node crek-cv-master.mjs status --config C [--json]
 *   node crek-cv-master.mjs export --config C [--out <pdf> | --write-master] [--json]
 *   node crek-cv-master.mjs text   --config C [--from source|pdf] [--json]
 *
 * cv.master is the PDF CREK reads and hashes; cv.master_source (optional, absolute or relative to the
 * config) is the .doc / .docx / .odt the candidate edits. When the source is newer than the PDF, the
 * PDF — and everything built from it — describes an old CV.
 *
 * status  both files: exists, modification time, SHA-256; whether the source is newer than the PDF
 *         ("export it") and whether cv.master_sha256 still matches the PDF ("run crek:profile").
 * export  LibreOffice: soffice --headless --convert-to pdf --outdir <tmp> <source>, with a throwaway
 *         LibreOffice profile (a running LibreOffice would otherwise swallow the job). Writes to
 *         --out, or next to the source (<name>.pdf); over cv.master only with --write-master. Prints
 *         the new SHA-256. Never edits the config: it prints what crek:profile must do.
 * text    the plain text of the master CV for crek:profile, and where it came from (stderr, or
 *         "method" in --json): from the source via soffice --convert-to txt, or catdoc for .doc,
 *         or pdftotext from cv.master. --from pdf skips the source.
 *
 * Env: CREK_SOFFICE (the LibreOffice binary; default soffice, then libreoffice on PATH),
 *      CREK_CATDOC, CREK_PDFTOTEXT. Temporary files go to the system temp dir (TMPDIR).
 *
 * Exit: 0 fine; 1 the conversion failed; 2 usage or config error; 3 (status) the source is newer
 * than the PDF or the PDF changed since crek:profile — something to do.
 */
import { readFileSync, existsSync, statSync, mkdtempSync, rmSync, readdirSync, copyFileSync, renameSync, mkdirSync, chmodSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, dirname, join, basename, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { pruneBackups } from './crek-migrations.mjs';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const SOURCE_EXT = ['.doc', '.docx', '.odt', '.rtf'];
const CMD = 'node "${CLAUDE_PLUGIN_ROOT}/assets/crek-cv-master.mjs"';

function onPath(name) {
  return String(process.env.PATH ?? '').split(':').some((d) => d && existsSync(join(d, name)));
}

/** The LibreOffice binary: CREK_SOFFICE, else soffice or libreoffice on PATH; null when none. */
export function sofficeBin() {
  if (process.env.CREK_SOFFICE) return process.env.CREK_SOFFICE;
  return ['soffice', 'libreoffice'].find(onPath) ?? null;
}

function info(path) {
  if (!path) return null;
  if (!existsSync(path)) return { path, exists: false };
  const st = statSync(path);
  return { path, exists: true, mtime: st.mtime.toISOString(), mtime_ms: st.mtimeMs, sha256: sha(path) };
}

/** Both files of cv (master and master_source), resolved against the config directory. */
export function masterFiles(cfg, configDir) {
  const cv = obj(cfg?.cv) ?? {};
  return {
    master: typeof cv.master === 'string' && cv.master ? info(resolve(configDir, cv.master)) : null,
    source: typeof cv.master_source === 'string' && cv.master_source ? info(resolve(configDir, cv.master_source)) : null,
  };
}

/** Problems with cv.master_source for crek-config-check: {errors, warnings, notes}. */
export function cvMasterProblems(cfg, configDir, configPath = join(configDir, 'crek.config.json')) {
  const errors = [];
  const warnings = [];
  const notes = [];
  const cv = obj(cfg?.cv);
  if (!cv || cv.master_source === undefined) return { errors, warnings, notes };
  if (typeof cv.master_source !== 'string' || !cv.master_source) {
    errors.push('cv.master_source must be a path (the .doc / .docx / .odt you edit), absolute or relative to crek.config.json');
    return { errors, warnings, notes };
  }
  const { master, source } = masterFiles(cfg, configDir);
  const exportCmd = `${CMD} export --config ${configPath} --write-master`;
  if (!source.exists) {
    errors.push(`cv.master_source points at ${source.path}, which does not exist`);
    return { errors, warnings, notes };
  }
  if (master && master.path === source.path) {
    errors.push('cv.master_source is the same file as cv.master — it is the document you edit (.doc / .docx / .odt), cv.master the PDF exported from it');
    return { errors, warnings, notes };
  }
  if (!SOURCE_EXT.includes(extname(source.path).toLowerCase())) {
    warnings.push(`cv.master_source ${basename(source.path)} is not a .doc, .docx, .odt or .rtf file — export may not work`);
  }
  if (master && !master.exists) {
    notes.push(`cv.master does not exist yet — export it from the source: ${exportCmd}`);
  } else if (master && source.mtime_ms > master.mtime_ms) {
    warnings.push(`the master CV source ${basename(source.path)} (${source.mtime.slice(0, 16).replace('T', ' ')}) is newer than cv.master `
      + `(${master.mtime.slice(0, 16).replace('T', ' ')}) — export it: ${exportCmd}, then run crek:profile`);
  }
  if (!sofficeBin()) notes.push('LibreOffice (soffice) is not installed — crek-cv-master.mjs cannot export cv.master_source; export it to PDF by hand');
  return { errors, warnings, notes };
}

/** Run soffice --convert-to <to> on src into a fresh temp dir → the produced file's path (caller removes tmp). */
function convert(src, to, tmp) {
  const bin = sofficeBin();
  if (!bin) throw new Error('LibreOffice is not installed (no soffice or libreoffice on PATH; set CREK_SOFFICE)');
  const profile = pathToFileURL(join(tmp, 'profile')).href;
  const outdir = join(tmp, 'out');
  const r = spawnSync(bin, [`-env:UserInstallation=${profile}`, '--headless', '--convert-to', to, '--outdir', outdir, src],
    { encoding: 'utf8', timeout: 180000 });
  if (r.error) throw new Error(`${bin} failed: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${bin} exited with ${r.status}${r.stderr ? `: ${r.stderr.trim()}` : ''}`);
  const ext = `.${to.split(':')[0]}`;
  const produced = existsSync(outdir) ? readdirSync(outdir).find((n) => extname(n).toLowerCase() === ext) : null;
  if (!produced) throw new Error(`${bin} reported success but wrote no ${ext} file${r.stderr ? ` (${r.stderr.trim()})` : ''} — is the document open with a lock, or damaged?`);
  return join(outdir, produced);
}

function withTmp(fn) {
  const tmp = mkdtempSync(join(tmpdir(), 'crek-cv-master-'));
  try { return fn(tmp); } finally { rmSync(tmp, { recursive: true, force: true }); }
}

/** Export the source to target (atomic replace) → {path, sha256}. */
export function exportPdf(sourcePath, target) {
  return withTmp((tmp) => {
    const produced = convert(sourcePath, 'pdf', tmp);
    const part = `${target}.crek-part`;
    copyFileSync(produced, part);
    renameSync(part, target);
    return { path: target, sha256: sha(target) };
  });
}

/** Plain text of the master CV → {text, method, path}. from: "source" (default, falls back) or "pdf". */
export function masterText(cfg, configDir, { from = 'source' } = {}) {
  const { master, source } = masterFiles(cfg, configDir);
  const tried = [];
  if (from !== 'pdf' && source?.exists) {
    if (sofficeBin()) {
      try {
        const text = withTmp((tmp) => readFileSync(convert(source.path, 'txt:Text (encoded):UTF8', tmp), 'utf8'));
        return { text, method: 'soffice --convert-to txt', path: source.path };
      } catch (err) { tried.push(err.message); }
    } else tried.push('LibreOffice not installed');
    if (extname(source.path).toLowerCase() === '.doc') {
      const r = spawnSync(process.env.CREK_CATDOC || 'catdoc', ['-d', 'utf-8', '-w', source.path], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      if (!r.error && r.status === 0) return { text: r.stdout, method: 'catdoc', path: source.path };
      tried.push(r.error?.code === 'ENOENT' ? 'catdoc not installed' : `catdoc failed${r.stderr ? `: ${r.stderr.trim()}` : ''}`);
    }
  }
  if (!master?.exists) throw new Error(`no text: ${master ? `cv.master ${master.path} does not exist` : 'cv.master is not set'}${tried.length ? ` (source: ${tried.join('; ')})` : ''}`);
  const r = spawnSync(process.env.CREK_PDFTOTEXT || 'pdftotext', ['-q', '-enc', 'UTF-8', '-layout', master.path, '-'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) {
    throw new Error(`pdftotext ${r.error?.code === 'ENOENT' ? 'is not installed (poppler-utils)' : 'failed'} on ${master.path}${tried.length ? ` (source: ${tried.join('; ')})` : ''}`);
  }
  return { text: r.stdout, method: 'pdftotext', path: master.path, ...(tried.length ? { source_skipped: tried } : {}) };
}

// ---------------------------------------------------------------- CLI

const USAGE = `usage:
  node crek-cv-master.mjs status --config C [--json]
  node crek-cv-master.mjs export --config C [--out <pdf> | --write-master] [--json]
  node crek-cv-master.mjs text   --config C [--from source|pdf] [--json]`;

const PROFILE_TODO = 'cv.master changed: run crek:profile — it re-reads the CV, rebuilds profile_inventory and sets '
  + 'cv.master_sha256 and profile_inventory.source_sha256 together; CVs built but not sent yet must be rebuilt (their stamp names the old master)';

export function main(argv) {
  const [cmd, ...rest] = argv;
  const o = { flags: new Set() };
  const json = rest.includes('--json');
  const fail = (msg, code = 2) => {
    if (json) console.log(JSON.stringify({ ok: false, code, error: msg }, null, 2));
    else console.error(`error: ${msg}`);
    process.exitCode = code;
  };
  if (!['status', 'export', 'text'].includes(cmd)) return fail(`${cmd ? `unknown command ${cmd}` : 'missing command'}\n${USAGE}`);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (['--config', '--out', '--from'].includes(a)) {
      if (rest[i + 1] === undefined || rest[i + 1].startsWith('--')) return fail(`${a} needs a value`);
      o[a.slice(2)] = rest[++i];
    } else if (['--json', '--write-master'].includes(a)) o.flags.add(a);
    else return fail(`unknown argument ${a}\n${USAGE}`);
  }
  if (!o.config) return fail(`--config <crek.config.json> is required\n${USAGE}`);
  const configPath = resolve(o.config);
  let cfg;
  try { cfg = JSON.parse(readFileSync(configPath, 'utf8')); } catch (err) {
    return fail(existsSync(configPath) ? `${configPath} is not valid JSON — ${err.message}` : `${configPath} does not exist`);
  }
  const configDir = dirname(configPath);
  const { master, source } = masterFiles(cfg, configDir);
  const exportCmd = `${CMD} export --config ${configPath} --write-master`;

  if (cmd === 'status') {
    const todo = [];
    if (!master) return fail('cv.master is not set');
    if (source?.exists && master.exists && source.mtime_ms > master.mtime_ms) todo.push(`source newer than the PDF → export: ${exportCmd}`);
    if (source?.exists && !master.exists) todo.push(`cv.master does not exist → export: ${exportCmd}`);
    if (source && !source.exists) todo.push(`cv.master_source ${source.path} does not exist — fix the path`);
    if (master.exists && cfg.cv?.master_sha256 && cfg.cv.master_sha256 !== master.sha256) todo.push('cv.master changed since crek:profile → run crek:profile');
    if (master.exists && !cfg.cv?.master_sha256) todo.push('cv.master_sha256 is not set → run crek:profile');
    const strip = (f) => (f ? Object.fromEntries(Object.entries(f).filter(([k]) => k !== 'mtime_ms')) : null);
    const code = todo.length ? 3 : 0;
    const line = (label, f) => (f ? `  ${label.padEnd(7)} ${f.path}\n          ${f.exists ? `${f.mtime.slice(0, 19).replace('T', ' ')}  sha256 ${f.sha256}` : 'MISSING'}` : `  ${label.padEnd(7)} (cv.master_source not set — CREK cannot tell when the document you edit is newer than the PDF)`);
    if (json) console.log(JSON.stringify({ ok: code === 0, code, master: strip(master), source: strip(source), profile_sha256: cfg.cv?.master_sha256 ?? null, todo }, null, 2));
    else console.log([`crek-cv-master status — ${configPath}`, line('master', master), line('source', source),
      ...(todo.length ? todo.map((t) => `  TODO    ${t}`) : ['  OK      the PDF is current and crek:profile has read it'])].join('\n'));
    process.exitCode = code;
    return;
  }

  if (cmd === 'export') {
    if (!source) return fail('cv.master_source is not set — nothing to export from (set it to the .doc / .docx / .odt you edit)');
    if (!source.exists) return fail(`cv.master_source ${source.path} does not exist`);
    if (o.out && o.flags.has('--write-master')) return fail('give --out or --write-master, not both');
    let target;
    if (o.flags.has('--write-master')) {
      if (!master) return fail('cv.master is not set — nowhere to write with --write-master');
      target = master.path;
    } else {
      target = resolve(o.out ?? join(dirname(source.path), `${basename(source.path, extname(source.path))}.pdf`));
      if (master && target === master.path) return fail(`${target} is cv.master — pass --write-master to replace it`);
    }
    if (target === source.path) return fail('the output would overwrite the source document');
    const before = existsSync(target) ? sha(target) : null;
    // The PDF a stranger gets is never replaced without a copy of the one before it.
    let saved = null;
    if (before && master && target === master.path) {
      const bdir = join(dirname(configPath), 'tmp', 'crek-backups');
      mkdirSync(bdir, { recursive: true, mode: 0o700 });
      const d = new Date();
      const p2 = (n) => String(n).padStart(2, '0');
      saved = join(bdir, `${basename(target)}.${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`);
      copyFileSync(target, saved);
      chmodSync(saved, 0o600);
      pruneBackups(bdir, `${basename(target)}.`);
    }
    let r;
    try { r = exportPdf(source.path, target); } catch (err) { return fail(err.message, 1); }
    const isMaster = master && target === master.path;
    const changed = before !== r.sha256;
    const next = isMaster
      ? (changed ? PROFILE_TODO : 'cv.master is byte-identical to before — nothing else to do')
      : `not cv.master: to make it the master, rerun with --write-master (or copy it over ${master?.path ?? 'cv.master'})`;
    if (json) console.log(JSON.stringify({ ok: true, code: 0, path: r.path, sha256: r.sha256, master: !!isMaster, changed, next, backup: saved }, null, 2));
    else console.log(`OK: ${r.path}\n  sha256 ${r.sha256}${changed ? '' : ' (unchanged)'}${saved ? `\n  the PDF before: ${saved}` : ''}\n  next: ${next}`);
    return;
  }

  // text
  if (o.from && !['source', 'pdf'].includes(o.from)) return fail('--from takes source or pdf');
  let r;
  try { r = masterText(cfg, configDir, { from: o.from ?? 'source' }); } catch (err) { return fail(err.message, 1); }
  const warn = [];
  if (r.path === source?.path && master?.exists && source.mtime_ms > master.mtime_ms) {
    warn.push(`the source is newer than cv.master — export it (${exportCmd}) so the PDF, its SHA-256 and this text agree`);
  }
  if (r.path === source?.path && master?.exists && source.mtime_ms <= master.mtime_ms) {
    warn.push('text read from the source document; cv.master_sha256 is the SHA-256 of cv.master (the PDF), not of the source');
  }
  if (json) console.log(JSON.stringify({ ok: true, code: 0, method: r.method, path: r.path, master_sha256: master?.exists ? master.sha256 : null, warnings: warn, ...(r.source_skipped ? { source_skipped: r.source_skipped } : {}), text: r.text }, null, 2));
  else {
    console.error(`crek-cv-master text: ${r.method} from ${r.path}${r.source_skipped ? ` (source skipped: ${r.source_skipped.join('; ')})` : ''}`);
    for (const w of warn) console.error(`warning: ${w}`);
    process.stdout.write(r.text.endsWith('\n') ? r.text : `${r.text}\n`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (err) { console.error(`error: ${err.stack ?? err}`); process.exitCode = 2; }
}
