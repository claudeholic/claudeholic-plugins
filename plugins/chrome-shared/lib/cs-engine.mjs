// SPDX-License-Identifier: GPL-3.0-only
/**
 * cs-engine — everything the plugin knows about the installed chrome-devtools-mcp package and how to
 * start it. The only file that knows a path inside the package (the legacy one, below).
 *
 * Engines live in ~/.cache/chrome-shared/engine/<version>/ (an `npm install --prefix` there) with
 * engine/current -> <version>. Since 1.13.0 the package is built inside devtools-frontend and its
 * files moved (build/src/... -> out/Default/gen/src/...); the layout may move again. The one stable
 * contract is "bin" in the package's package.json, so:
 *
 *   - resolveEngineEntry reads the engine file from "bin";
 *   - linkEntry makes <versionDir>/entry -> that file (relative link) — the wrapper, the stubs and the
 *     mux daemon start ~/.cache/chrome-shared/engine/current/entry and never a path inside the package;
 *   - linkEntry also makes the LEGACY path (the fixed one of plugins <= 1.10.0) a link to the same file
 *     when the package lacks it: mux daemons and stubs of those versions live for weeks and start the
 *     engine through engine/current/<LEGACY_ENTRY> on every engine restart;
 *   - smokeTest starts the engine before engine/current is switched to it (MCP initialize + tools/list,
 *     with --browserUrl at port 1, so the shared Chrome is never woken);
 *   - ensureCurrentEntry links an engine installed by an older plugin (no entry link yet).
 *
 * CLI (used by bin/chrome-shared-mcp; exit 0 = ok, 1 = rejected, 2 = usage; one line on stdout when
 * ok, one line on stderr with the reason otherwise):
 *   node cs-engine.mjs link <versionDir>            -> the entry link's target
 *   node cs-engine.mjs smoke <versionDir> <version> -> "smoke ok: <v>, <n> tools, <ms> ms"
 *   node cs-engine.mjs ensure <engineDir>           -> linked | ok | none
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const PKG = 'chrome-devtools-mcp';
export const BIN = 'chrome-devtools-mcp';
// Old fixed path (plugins <= 1.10.0 start the engine through it): kept working by a compat link.
export const LEGACY_ENTRY = `node_modules/${PKG}/build/src/bin/chrome-devtools-mcp.js`;
export const ENTRY_LINK = 'entry';
export const SMOKE_BROWSER_URL = 'http://127.0.0.1:1';
export const SMOKE_TIMEOUT_MS = 30_000;

const within = (dir, p) => p.startsWith(dir + path.sep);

/**
 * versionDir = ~/.cache/chrome-shared/engine/<v>. Returns the absolute real path of the engine's bin
 * file; throws an Error with the reason.
 */
export function resolveEngineEntry(versionDir, { pkg = PKG, bin = BIN } = {}) {
  const pkgDir = path.join(fs.realpathSync(versionDir), 'node_modules', pkg);
  let j;
  try {
    j = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  } catch (err) {
    throw new Error(`package.json of ${pkg} missing or unreadable: ${err.code || err.message}`);
  }
  if (!j || typeof j !== 'object') throw new Error(`package.json of ${pkg} is not an object`);
  const rel = typeof j.bin === 'string' ? (j.name === bin ? j.bin : null)
    : (j.bin && typeof j.bin === 'object' && typeof j.bin[bin] === 'string' ? j.bin[bin] : null);
  if (!rel) throw new Error(`no "${bin}" in bin of ${pkg}@${j.version}`);
  const realPkgDir = fs.realpathSync(pkgDir);
  const abs = path.resolve(realPkgDir, rel);
  if (!within(realPkgDir, abs)) throw new Error(`bin outside the package: ${rel}`);
  let real;
  try {
    real = fs.realpathSync(abs);
    if (!fs.statSync(real).isFile()) throw new Error('not a file');
  } catch {
    throw new Error(`bin file missing: ${rel}`);
  }
  if (!within(realPkgDir, real)) throw new Error(`bin outside the package: ${rel}`);
  return real;
}

// Make `link` a symlink to `target` atomically: a new link next to it, renamed over the old one.
function atomicSymlink(target, link) {
  const tmp = path.join(path.dirname(link), `.${path.basename(link)}.${process.pid}`);
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(target, tmp);
  try {
    fs.renameSync(tmp, link);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Creates <versionDir>/entry (relative link to the bin file, atomic) and the legacy compat link when
 * that path does not exist (a dangling link there is replaced). Returns {entry, real, target, legacy:
 * 'created' | 'exists'}; throws with the reason (see resolveEngineEntry).
 */
export function linkEntry(versionDir, opts = {}) {
  const dir = fs.realpathSync(versionDir);
  const real = resolveEngineEntry(dir, opts);
  const entry = path.join(dir, ENTRY_LINK);
  const target = path.relative(dir, real);
  atomicSymlink(target, entry);

  const legacyPath = path.join(dir, opts.legacyEntry ?? LEGACY_ENTRY);
  let legacy = 'exists';
  if (!fs.existsSync(legacyPath)) { // follows links: a dangling one is "missing" too
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    atomicSymlink(path.relative(path.dirname(legacyPath), real), legacyPath);
    legacy = 'created';
  }
  return { entry, real, target, legacy };
}

/**
 * Self-heal: when <engineDir>/current exists and has no working entry link, links it. Returns
 * 'linked' | 'ok' | 'none' ('none' = no current at all); throws when current cannot be linked.
 */
export function ensureCurrentEntry(engineDir, opts = {}) {
  const current = path.join(engineDir, 'current');
  try { fs.lstatSync(current); } catch { return 'none'; }
  if (fs.existsSync(path.join(current, ENTRY_LINK))) return 'ok';
  linkEntry(current, opts);
  return 'linked';
}

/**
 * Spawns node <entry> --browserUrl=http://127.0.0.1:1 and does initialize -> notifications/initialized
 * -> tools/list. Resolves {ok, version, tools: [names], ms, error, pid}. Never rejects. The child is
 * gone when it resolves (SIGTERM, then SIGKILL after 2 s; SIGKILL at once on a timeout).
 */
export function smokeTest(entry, { expectVersion, timeoutMs = SMOKE_TIMEOUT_MS, cwd, env } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const res = { ok: false, version: null, tools: [], ms: 0, error: null, pid: null };
    let child;
    try {
      child = spawn(process.execPath, [entry, `--browserUrl=${SMOKE_BROWSER_URL}`], {
        stdio: ['pipe', 'pipe', 'pipe'],
        cwd,
        env: {
          ...process.env,
          ...env,
          CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1',
          CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1',
        },
      });
    } catch (err) {
      res.error = `spawn failed: ${err.message}`;
      resolve(res);
      return;
    }
    res.pid = child.pid ?? null;
    let done = false, exited = false, stdout = '', stderr = '', exitInfo = null;
    let timer = null, killTimer = null, exitGrace = null;

    // The reason of a crash: the first line naming an error (node prints the failing source line
    // first), else the first line.
    const firstStderrLine = () => {
      const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
      return lines.find((l) => /\b\w*Error\b|\bERR_[A-Z_]+/.test(l)) ?? lines[0] ?? '';
    };
    const finish = (error, { hard = false } = {}) => {
      if (done) return;
      done = true;
      clearTimeout(timer); clearTimeout(exitGrace);
      res.ms = Date.now() - t0;
      res.error = error;
      res.ok = !error;
      if (exited) { resolve(res); return; }
      try { child.kill(hard ? 'SIGKILL' : 'SIGTERM'); } catch {}
      if (!hard) killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 2000);
    };
    const send = (msg) => { try { child.stdin.write(JSON.stringify(msg) + '\n'); } catch {} };

    child.stdin.on('error', () => {}); // EPIPE when the engine is already gone; the exit says why
    child.stderr.on('data', (c) => { if (stderr.length < 2048) stderr = (stderr + c).slice(0, 2048); });
    child.stdout.on('data', (c) => {
      stdout += c;
      let nl;
      while (!done && (nl = stdout.indexOf('\n')) !== -1) {
        const line = stdout.slice(0, nl).trim();
        stdout = stdout.slice(nl + 1);
        if (!line) continue;
        let m;
        try { m = JSON.parse(line); } catch { finish(`not JSON-RPC on stdout: ${line.slice(0, 120)}`); return; }
        if (m?.id === 1) {
          if (m.error) { finish(`initialize error: ${JSON.stringify(m.error).slice(0, 200)}`); return; }
          res.version = m.result?.serverInfo?.version ?? null;
          if (expectVersion && res.version !== expectVersion) {
            finish(`version ${res.version} != ${expectVersion}`);
            return;
          }
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        } else if (m?.id === 2) {
          if (m.error) { finish(`tools/list error: ${JSON.stringify(m.error).slice(0, 200)}`); return; }
          const tools = Array.isArray(m.result?.tools) ? m.result.tools : [];
          res.tools = tools.map((t) => t?.name).filter((n) => typeof n === 'string');
          finish(res.tools.length ? null : 'empty tool list');
          return;
        }
        // Anything else (a notification, a log message) is fine.
      }
    });
    child.on('error', (err) => {
      exited = true; // never spawned (or cannot be signalled)
      finish(`spawn failed: ${err.message}`);
      clearTimeout(killTimer);
      resolve(res);
    });
    child.on('exit', (code, signal) => {
      exited = true;
      exitInfo = signal ? `signal ${signal}` : `code ${code}`;
      clearTimeout(killTimer);
      if (done) { resolve(res); return; }
      // Give stderr a moment to arrive ('close' below usually comes first).
      exitGrace = setTimeout(() => finish(`exited with ${exitInfo}: ${firstStderrLine()}`), 200);
    });
    child.on('close', () => {
      if (!done && exitInfo) finish(`exited with ${exitInfo}: ${firstStderrLine()}`);
    });

    timer = setTimeout(() => finish(`timeout after ${timeoutMs} ms`, { hard: true }), timeoutMs);
    send({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'chrome-shared-smoke', version: '1' } },
    });
  });
}

// ---------------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------------
const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim();

async function cli(argv) {
  const [cmd, a, b] = argv;
  try {
    if (cmd === 'link' && a) {
      const r = linkEntry(a);
      process.stdout.write(`entry -> ${r.target}${r.legacy === 'created' ? ' (legacy path linked)' : ''}\n`);
      return 0;
    }
    if (cmd === 'smoke' && a && b) {
      const r = await smokeTest(path.join(a, ENTRY_LINK), { expectVersion: b, cwd: a });
      if (r.ok) {
        process.stdout.write(`smoke ok: ${r.version}, ${r.tools.length} tools, ${r.ms} ms\n`);
        return 0;
      }
      process.stderr.write(`${oneLine(r.error)}\n`);
      return 1;
    }
    if (cmd === 'ensure' && a) {
      process.stdout.write(`${ensureCurrentEntry(a)}\n`);
      return 0;
    }
  } catch (err) {
    process.stderr.write(`${oneLine(err.message)}\n`);
    return 1;
  }
  process.stderr.write('usage: cs-engine.mjs link <versionDir> | smoke <versionDir> <version> | ensure <engineDir>\n');
  return 2;
}

const self = fileURLToPath(import.meta.url);
let invoked = false;
try { invoked = !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(self); } catch {}
if (invoked) process.exitCode = await cli(process.argv.slice(2));
