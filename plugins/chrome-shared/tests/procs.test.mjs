// SPDX-License-Identifier: GPL-3.0-only
// cs-procs: which leftover plugin processes the download keeper stops or replaces, decided from
// `ps -eo pid=,ppid=,uid=,args=` text only (no real process is touched here).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  parsePs, parseListeners, pluginProcess, isClaude, hasClaudeAncestor, planCleanup, cmpVersion, CLEANUP_MS,
  stopProcess, startOwn,
} from '../lib/cs-procs.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';

const C = '/home/u/.claude/plugins/cache/claudeholic-plugins/chrome-shared';
const ENGINE = '/home/u/.cache/chrome-shared/engine/current/node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js --browserUrl=http://127.0.0.1:9227';
const ME = 1000, OTHER = 1001;

// Shaped after a real machine (10.12.2026): live sessions with 1.5.2, 1.6.0 and 1.8.0 stubs, a 1.6.0
// mux server started from a Claude Bash tool shell, a 1.5.2 proxy since October, Chrome, and
// another user's 1.5.2 mux server.
const PS = `
      1       0    0 /sbin/init
   1788       1 ${ME} /lib/systemd/systemd --user
 577557  577009 ${ME} claude --agent disp-m52 --dangerously-skip-permissions -r
 577683  577557 ${ME} node ${C}/1.6.0/bin/chrome-mux-stub.mjs ${ENGINE}
1918510 1918188 ${ME} claude
1918578 1918510 ${ME} node ${C}/1.5.2/bin/chrome-mux-stub.mjs ${ENGINE}
 403758  346296 ${ME} claude --agent disp-o55 --dangerously-skip-permissions
 786249  403758 ${ME} node ${C}/1.8.0/bin/chrome-mux-stub.mjs ${ENGINE}
 786254  786249 ${ME} node ${C}/1.8.0/bin/chrome-download-keeper.mjs
1815234    1788 ${ME} /bin/bash -c source /home/u/.claude/shell-snapshots/snapshot-bash-1.sh && eval 'node ${C}/1.6.0/bin/chrome-mux-server.mjs ${ENGINE}'
1815236 1815234 ${ME} node ${C}/1.6.0/bin/chrome-mux-server.mjs ${ENGINE}
1937657       1 ${ME} node ${C}/1.5.2/bin/chrome-lazy-proxy.mjs
1033253       1 ${ME} /opt/google/chrome/chrome --user-data-dir=/home/u/.cache/chrome-devtools-mcp/chrome-shared-profile --remote-debugging-port=9226
1964658       1 ${OTHER} node /home/ctest/.claude/plugins/cache/claudeholic-plugins/chrome-shared/1.5.2/bin/chrome-mux-server.mjs ${ENGINE}
`;

// ss -ltnpH and ss -xlpH as they look on that machine (another user's socket has no pid).
const SS = `LISTEN 0      511    127.0.0.1:9227 0.0.0.0:* users:(("node",pid=1937657,fd=21))
LISTEN 0      4096   127.0.0.1:9226 0.0.0.0:* users:(("chrome",pid=1033253,fd=80))
u_str LISTEN 0      511       /home/u/.cache/chrome-shared/mux.sock 650342129 * 0 users:(("node",pid=1815236,fd=21))
u_str LISTEN 0      511       /home/ctest/.cache/chrome-shared/mux.sock 312922699 * 0
u_str LISTEN 0      511       @chrome-shared-download-keeper-1000-9226 680427641 * 0 users:(("node",pid=786254,fd=21))`;
const WHERE = { listeners: parseListeners(SS), muxSocket: '/home/u/.cache/chrome-shared/mux.sock', proxyAddr: '127.0.0.1:9227' };

const procs = () => parsePs(PS);
const plan = (opts = {}) => planCleanup(procs(), { uid: ME, version: '1.8.2', proxyBusy: false, ...WHERE, ...opts });

test('parsePs reads pid, ppid, uid and the command line', () => {
  const p = procs().find((x) => x.pid === 577683);
  assert.deepEqual([p.ppid, p.uid, p.argv[0], p.argv[1]], [577557, ME, 'node', `${C}/1.6.0/bin/chrome-mux-stub.mjs`]);
  assert.equal(parsePs('garbage\n\n  12 1 0 x').length, 1);
});

test('pluginProcess: only node running a script of a versioned chrome-shared directory', () => {
  const by = (pid) => pluginProcess(procs().find((x) => x.pid === pid));
  assert.deepEqual(by(577683), { role: 'mux-stub', version: '1.6.0' });
  assert.deepEqual(by(1815236), { role: 'mux-server', version: '1.6.0' });
  assert.deepEqual(by(1937657), { role: 'lazy-proxy', version: '1.5.2' });
  assert.deepEqual(by(786254), { role: 'download-keeper', version: '1.8.0' });
  assert.equal(by(1815234), null, 'the bash shell that started the server is not a plugin process');
  assert.equal(by(1033253), null, 'Chrome');
  assert.equal(pluginProcess({ argv: ['node', '/repo/plugins/chrome-shared/bin/chrome-mux-stub.mjs'] }), null, 'development copy');
});

test('isClaude and hasClaudeAncestor', () => {
  assert.equal(isClaude({ argv: ['claude'] }), true);
  assert.equal(isClaude({ argv: ['/usr/bin/claude', '-r'] }), true);
  assert.equal(isClaude({ argv: ['node', '/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js'] }), true);
  assert.equal(isClaude({ argv: ['/bin/bash', '-c', 'claude'] }), false);
  const ps = procs();
  const byPid = new Map(ps.map((p) => [p.pid, p]));
  assert.equal(hasClaudeAncestor(byPid.get(786254), byPid), true, 'keeper under a stub under claude');
  assert.equal(hasClaudeAncestor(byPid.get(1815236), byPid), false);
});

test('the real-shaped machine: stubs of live sessions stay, old idle server and proxy are replaced', () => {
  assert.deepEqual(plan().map(({ pid, role, action }) => [pid, role, action]), [
    [1815236, 'mux-server', 'replace'],
    [1937657, 'lazy-proxy', 'replace'],
  ]);
});

test('never another user, never Chrome, never the keeper, never a live session stub of any version', () => {
  const pids = plan().map((s) => s.pid);
  for (const pid of [1964658, 1033253, 786254, 786249, 577683, 1918578, 1815234]) assert.equal(pids.includes(pid), false, String(pid));
});

test('a stub whose session is gone (re-parented to init or systemd) is stopped, whatever its version', () => {
  const ps = parsePs(`${PS}
 999001       1 ${ME} node ${C}/1.8.2/bin/chrome-mux-stub.mjs ${ENGINE}
 999002    1788 ${ME} node ${C}/1.6.0/bin/chrome-mux-stub.mjs ${ENGINE}
 999003  424242 ${ME} node ${C}/1.6.0/bin/chrome-mux-stub.mjs ${ENGINE}
 999004       1 ${OTHER} node /home/ctest/.claude/plugins/cache/claudeholic-plugins/chrome-shared/1.5.2/bin/chrome-mux-stub.mjs ${ENGINE}`);
  const p = planCleanup(ps, { uid: ME, version: '1.8.2', proxyBusy: true, ...WHERE });
  assert.deepEqual(p.filter((s) => s.role === 'mux-stub').map((s) => [s.pid, s.action]), [[999001, 'stop'], [999002, 'stop'], [999003, 'stop']]);
});

test('a stub under a shell under claude (a session started from a terminal tool) stays', () => {
  const ps = parsePs(`${PS}
 888001  577557 ${ME} /bin/bash
 888002  888001 ${ME} node ${C}/1.6.0/bin/chrome-mux-stub.mjs ${ENGINE}`);
  assert.equal(planCleanup(ps, { uid: ME, version: '1.8.2' }).some((s) => s.pid === 888002), false);
});

test('mux server with its engine running is left alone', () => {
  const ps = parsePs(`${PS}
 777001 1815236 ${ME} node /home/u/.cache/chrome-shared/engine/current/node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js`);
  assert.equal(planCleanup(ps, { uid: ME, version: '1.8.2', proxyBusy: false, ...WHERE }).some((s) => s.role === 'mux-server'), false);
});

test('proxy with an open connection (or unknown) is left alone', () => {
  assert.equal(plan({ proxyBusy: true }).some((s) => s.role === 'lazy-proxy'), false);
  assert.equal(planCleanup(procs(), { uid: ME, version: '1.8.2', ...WHERE }).some((s) => s.role === 'lazy-proxy'), false, 'default is busy');
});

test('same or newer singletons are left alone', () => {
  assert.deepEqual(planCleanup(procs(), { uid: ME, version: '1.5.2', proxyBusy: false, ...WHERE }), []);
  assert.deepEqual(planCleanup(procs(), { uid: ME, version: '1.6.0', proxyBusy: false, ...WHERE }).map((s) => s.role), ['lazy-proxy']);
});

test('parseListeners maps own pids to what they listen on', () => {
  const l = parseListeners(SS);
  assert.deepEqual(l.get(1937657), ['127.0.0.1:9227']);
  assert.deepEqual(l.get(1815236), ['/home/u/.cache/chrome-shared/mux.sock']);
  assert.equal([...l.values()].flat().includes('/home/ctest/.cache/chrome-shared/mux.sock'), false);
});

test('singletons on another socket or port (another HOME, CS_PROXY_PORT) are not replaced', () => {
  assert.deepEqual(plan({ muxSocket: '/tmp/test-home/.cache/chrome-shared/mux.sock', proxyAddr: '127.0.0.1:9262' }), []);
  assert.deepEqual(plan({ listeners: new Map() }), [], 'unknown listeners: nothing replaced');
});

test('cmpVersion', () => {
  assert.ok(cmpVersion('1.6.0', '1.8.2') < 0);
  assert.ok(cmpVersion('1.10.0', '1.9.9') > 0);
  assert.equal(cmpVersion('1.8.2', '1.8.2'), 0);
});

test('keeper and stub wiring', () => {
  const keeper = readFileSync(fileURLToPath(new URL('../bin/chrome-download-keeper.mjs', import.meta.url)), 'utf8');
  assert.match(keeper, /from '\.\.\/lib\/cs-procs\.mjs'/);
  assert.match(keeper, /CS_CLEANUP !== '0'/);
  assert.match(keeper, /setInterval\(cleanup, CLEANUP_MS\)/);
  assert.equal(CLEANUP_MS, 60_000);
  const stub = readFileSync(fileURLToPath(new URL('../bin/chrome-mux-stub.mjs', import.meta.url)), 'utf8');
  assert.match(stub, /process\.ppid !== SESSION_PID/);
});

// The two steps on processes this test starts itself (never a real plugin process).
test('stopProcess / startOwn on test processes: pid-reuse check, SIGTERM, replacement with the old args', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-procs-'));
  const oldBin = join(root, 'chrome-shared', '1.6.0', 'bin'), newBin = join(root, 'chrome-shared', '1.8.2', 'bin');
  mkdirSync(oldBin, { recursive: true }); mkdirSync(newBin, { recursive: true });
  const marker = join(root, 'started.json');
  writeFileSync(join(oldBin, 'chrome-mux-server.mjs'), 'setInterval(() => {}, 1000);\n');
  writeFileSync(join(newBin, 'chrome-mux-server.mjs'),
    `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)));\n`);
  const old = spawn(process.execPath, [join(oldBin, 'chrome-mux-server.mjs'), '/engine.js', '--browserUrl=http://127.0.0.1:1'], { stdio: 'ignore' });
  try {
    await new Promise((r) => setTimeout(r, 300));
    const args = `${process.execPath} ${join(oldBin, 'chrome-mux-server.mjs')} /engine.js --browserUrl=http://127.0.0.1:1`;
    assert.equal(await stopProcess(old.pid, `${args} something-else`), null, 'another command line: not touched');
    assert.equal(old.exitCode, null);
    const argv = await stopProcess(old.pid, args);
    assert.deepEqual(argv.slice(2), ['/engine.js', '--browserUrl=http://127.0.0.1:1']);
    startOwn('mux-server', argv, newBin);
    for (let i = 0; i < 50 && !existsSync(marker); i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), ['/engine.js', '--browserUrl=http://127.0.0.1:1']);
  } finally {
    try { old.kill('SIGKILL'); } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

test('the engine path in the arguments (old fixed path or engine/current/entry) does not change the plan', () => {
  const NEW = '/home/u/.cache/chrome-shared/engine/current/entry --browserUrl=http://127.0.0.1:9227';
  const shape = (ps) => planCleanup(parsePs(ps), { uid: ME, version: '1.11.0', proxyBusy: false, ...WHERE })
    .map(({ pid, role, action }) => [pid, role, action]);
  assert.deepEqual(shape(PS.replaceAll(ENGINE, NEW)), shape(PS));
  assert.deepEqual(shape(PS.replaceAll(ENGINE, NEW)), [[1815236, 'mux-server', 'replace'], [1937657, 'lazy-proxy', 'replace']]);
});
