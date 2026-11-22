#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
/**
 * html-to-pdf — render a local HTML file to PDF using the Chrome that is already running.
 *
 *   node html-to-pdf.mjs <input.html> [output.pdf] [--port N] [--config crek.config.json --job ID]
 *
 * With --config (the way every tailored CV is built): BEFORE anything talks to the browser, the
 * visible text of the HTML is checked against the forbid phrases of cv.rules (crek-cv-check.mjs) —
 * a hit means no PDF, the hits listed, exit 1; a cv.rules entry that cannot be checked, or a missing
 * cv.master, exit 2. After printing, crek-build.json is written next to the PDF: the stamp tying the
 * file to the check, to the master CV it was built from, to the rules and to job --job (cv_dir is the
 * name of the HTML's directory). Without --config it prints as before, with a warning: the CV was not
 * checked and has no stamp, so crek-cv-check --upload refuses it.
 *
 * Whatever the options, a directory whose stamp says the CV was sent is the archive of what went
 * out: nothing is printed over it (exit 4) — build a new CV in a new directory.
 *
 * Why not `google-chrome --headless --print-to-pdf`: that spawns a second browser and depends
 * on the binary being installed under one particular name (google-chrome, chromium,
 * brave-browser, ... — it varies by distribution). The chrome-shared plugin, which this plugin
 * depends on, already keeps a browser running with its debugging port open. We ask that one.
 *
 * The page's own CSS decides paper size and margins (`preferCSSPageSize`), so the @page rule in
 * build_cv.py stays the single source of truth. Backgrounds are printed — without that the
 * header colour and zebra rows would come out white.
 *
 * The tab-number prefix chrome-shared puts in the title ("[60] Name - CV") is removed from the PDF's
 * Title metadata with pdftk; without pdftk the file is fine but its Title keeps the prefix (a
 * warning says so).
 *
 * Requires Node >= 22 (built-in WebSocket).
 */
import { readFileSync, writeFileSync, renameSync, unlinkSync, existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { resolve, basename, dirname, join } from 'node:path';
import { PORTS, findPort, closeTab, connect } from './crek-cdp.mjs';
import { openWorkTab } from './crek-window.mjs';
import { STAMP_NAME, readStamp, checkBuild, finishStamp } from './crek-cv-check.mjs';
import { cvMasterProblems } from './crek-cv-master.mjs';
import { pathToFileURL } from 'node:url';

function usage(msg) {
  if (msg) console.error(`error: ${msg}`);
  console.error('usage: node html-to-pdf.mjs <input.html> [output.pdf] [--port N] [--config crek.config.json --job ID|general]');
  process.exit(2);
}

const args = process.argv.slice(2);
let port = null;
let configPath = null;
let jobId = null;
const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port') { port = Number(args[++i]); continue; }
  if (args[i] === '--config' || args[i] === '--job') {
    const v = args[++i];
    if (v === undefined || v.startsWith('--')) usage(`${args[i - 1]} needs a value`);
    if (args[i - 1] === '--config') configPath = resolve(v); else jobId = v;
    continue;
  }
  positional.push(args[i]);
}
if (positional.length < 1) usage('missing input file');
if (port !== null && !Number.isInteger(port)) usage('--port takes a port number');
if (jobId !== null && !configPath) usage('--job goes with --config');
// A CV is built for one posting (no base variants since 1.13): the stamp names it — a pipeline row
// id, or "general" for a CV not meant for a posting (a recruiter's request, a profile), built in a
// directory of its own (General_YYYYMMDD) and checked and stamped the same way.
if (configPath && (jobId === null || !/^(\d+|general)$/.test(jobId))) usage('--config goes with --job <the pipeline row id> (or --job general for a CV not meant for one posting)');

const input = resolve(positional[0]);
// Default output: the input with .html / .htm replaced by .pdf, or ".pdf" appended to any other
// name — never the input itself.
const output = resolve(positional[1] ?? (/\.html?$/i.test(input) ? input.replace(/\.html?$/i, '.pdf') : `${input}.pdf`));
if (output === input) usage('the output would overwrite the input — give another output name');
try { readFileSync(input); } catch { usage(`cannot read ${input}`); }

// The directory of a CV that was sent is the archive of what went out — never print over it.
try {
  const prior = readStamp(join(dirname(output), STAMP_NAME));
  if (prior?.sent_at) {
    console.error(`error: the CV in ${dirname(output)} was sent (${prior.sent_at}) — that directory is the archive of what went out; `
      + 'build the new CV in a new directory (e.g. with a "b" suffix) instead');
    process.exit(4);
  }
} catch (err) { console.error(`warning: ${err.message}`); }

// The content gate — before any connection to the browser.
let gate = null;
if (configPath) {
  try {
    gate = checkBuild({ configPath, htmlPath: input, jobId });
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exit(2);
  }
  if (gate.hits.length) {
    console.error(`REFUSED: ${gate.hits.length} forbidden phrase(s) from cv.rules in the visible text of ${basename(input)} — no PDF written:`);
    for (const h of gate.hits) console.error(`  HIT  rule ${h.rule_index} (${h.pattern}): "${h.match}" — ${h.context}\n       rule: ${h.rule}`);
    console.error('Rewrite those passages from the master CV and rebuild.');
    process.exit(1);
  }
  if (jobId === null) console.error('warning: no --job — the stamp names no job, so crek-cv-check --upload refuses this PDF; rebuild with --job <id> for an application');
  if (basename(output) !== gate.names.file) console.error(`warning: the PDF is named ${basename(output)}, not ${gate.names.file} — upload it under the neutral name`);
  for (const w of cvMasterProblems(gate.cfg, gate.configDir).warnings) console.error(`warning: ${w}`);
} else {
  console.error('warning: no --config — this CV was NOT checked against cv.rules and gets no crek-build.json stamp, '
    + 'so it cannot be uploaded (crek-cv-check --upload refuses it); pass --config <crek.config.json> --job <id>');
}

const found = await findPort(port);
if (!found) {
  // The fallback: the browser binary of browser.pdf_command, headless — through the same gate
  // (above) and with the same stamp, so its PDF can be uploaded too.
  const cmd = gate?.cfg?.browser?.pdf_command;
  if (gate && typeof cmd === 'string' && cmd.trim()) {
    // Words as a shell would split them, quotes kept together ("/Applications/Google Chrome.app/…").
    const parts = [...cmd.trim().matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
    // An old PDF of an earlier build must not pass for this one: remove it first.
    try { unlinkSync(output); } catch { /* none */ }
    const r = spawnSync(parts[0], [...parts.slice(1), '--headless', '--disable-gpu', '--no-pdf-header-footer',
      `--print-to-pdf=${output}`, pathToFileURL(input).href], { encoding: 'utf8', timeout: 120000 });
    if (r.error || r.status !== 0 || !existsSync(output)) {
      console.error(`error: no chrome-shared port answered, and browser.pdf_command (${parts[0]}) failed: ${r.error?.message ?? String(r.stderr || r.status).trim().split('\n').slice(-1)[0]}`);
      process.exit(1);
    }
    const warning = fixTitle(output);
    if (warning) console.error(`warning: ${warning}`);
    console.log(`OK: ${basename(output)} via browser.pdf_command (${parts[0]}, headless) — chrome-shared did not answer`);
    const stampPath = finishStamp(gate.stamp, output);
    console.log(`stamp: ${stampPath} (job ${gate.stamp.job_id ?? '-'}, ${gate.entries.length} forbid pattern(s) checked, 0 hits)`);
    process.exit(0);
  }
  console.error(
    'error: no Chrome debugging port responded' +
    (port ? ` on ${port}` : ` (tried ${PORTS.join(', ')})`) + '.\n' +
    'Is the chrome-shared plugin running? Start it by opening any page through it, or pass --port'
    + (gate ? '; or set browser.pdf_command in the config (the fallback runs it headless, with the same check and stamp).' : '.'));
  process.exit(1);
}

/** Strip the [N] tab prefix from the PDF Title with pdftk. Returns a warning, or null. */
function fixTitle(file) {
  let meta;
  try {
    meta = execFileSync('pdftk', [file, 'dump_data'], { encoding: 'latin1', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    return err.code === 'ENOENT'
      ? 'pdftk is not installed — the PDF is fine, but its Title metadata may keep the "[N] " tab prefix (install pdftk, or check with pdfinfo)'
      : `pdftk could not read the PDF (${err.message.split('\n')[0]}) — its Title metadata may keep the "[N] " tab prefix`;
  }
  const fixed = meta.replace(/(InfoKey: Title\nInfoValue: )\[\d+\]\s*/, '$1');
  if (fixed === meta) return null;
  const tmpMeta = `${file}.meta`;
  const tmpPdf = `${file}.tmp`;
  try {
    writeFileSync(tmpMeta, fixed, 'latin1');
    execFileSync('pdftk', [file, 'update_info', tmpMeta, 'output', tmpPdf], { stdio: 'ignore' });
    renameSync(tmpPdf, file);
    return null;
  } catch (err) {
    return `pdftk could not rewrite the Title (${err.message.split('\n')[0]}) — it keeps the "[N] " tab prefix`;
  } finally {
    try { unlinkSync(tmpMeta); } catch { /* gone */ }
    try { unlinkSync(tmpPdf); } catch { /* gone */ }
  }
}

// Open the file in a fresh tab of CREK's work window, in the background (crek-window.mjs) — never in
// front of the user, never in the batch window; everything after this point runs inside
// try/finally, so the tab is closed whatever fails (the WebSocket connection included).
let target;
try {
  // A real file URL: "#", "?" or "%" in a directory name must not cut the path short.
  target = await openWorkTab(found.port, pathToFileURL(input).href);
  for (const w of target.warnings) console.error(`warning: ${w}`);
} catch (err) {
  console.error(`error: ${err.message}`);
  process.exit(1);
}

let page;
try {
  page = await connect(target.webSocketDebuggerUrl);
  const loaded = new Promise((ok) => page.on('Page.loadEventFired', ok));
  await page.send('Page.enable');
  // The tab was navigated to the file before we attached, so the load event may have fired
  // already. Reload to get a deterministic signal.
  await page.send('Page.reload', { ignoreCache: true });
  await Promise.race([
    loaded,
    new Promise((_, fail) => setTimeout(() => fail(new Error('page did not load in 20s')), 20000)),
  ]);

  // chrome-shared numbers its tabs by rewriting the page title ("[60] Name - CV"), and Chrome copies
  // document.title into the PDF Title field. Its MutationObserver restores the prefix asynchronously,
  // while printToPDF reads the title synchronously — so queue both commands back to back, without
  // awaiting the round-trip in between, and the print usually lands on the clean title.
  const titleFix = page.send('Runtime.evaluate', {
    expression: "document.title = document.title.replace(/^\\[\\d+\\]\\s/, '')",
  });
  const printing = page.send('Page.printToPDF', {
    printBackground: true,        // header colour, zebra rows
    displayHeaderFooter: false,   // no URL/date furniture — same as --no-pdf-header-footer
    preferCSSPageSize: true,      // the @page rule in the CV decides size and margins
    transferMode: 'ReturnAsBase64',
  }, 120000);
  await titleFix;
  const { data } = await printing;
  writeFileSync(output, Buffer.from(data, 'base64'));

  // When the prefix still made it into the Title, fix the metadata on the finished file.
  const warning = fixTitle(output);
  if (warning) console.error(`warning: ${warning}`);

  const kb = Math.round(Buffer.from(data, 'base64').length / 1024);
  console.log(`OK: ${basename(output)} (${kb} KB) via ${found.browser} on port ${found.port}`);
  // The stamp — after the Title fix, so its SHA-256 is the file's final one.
  if (gate) {
    const stampPath = finishStamp(gate.stamp, output);
    console.log(`stamp: ${stampPath} (job ${gate.stamp.job_id ?? '-'}, ${gate.entries.length} forbid pattern(s) checked, 0 hits)`);
  }
} catch (err) {
  console.error(`error: ${err.message}`);
  process.exitCode = 1;
} finally {
  page?.close();
  await closeTab(found.port, target.id);
}
