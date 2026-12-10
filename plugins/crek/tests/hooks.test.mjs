// SPDX-License-Identifier: GPL-3.0-only
// hooks/stale-scripts (1.15): a Bash command that runs an OLDER installed CREK's scripts — a skill
// text loaded before an update — is refused with the instruction to load the skill again; anything
// else passes untouched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const HOOK = `${ROOT}/hooks/stale-scripts`;
const OWN = JSON.parse(readFileSync(`${ROOT}/.claude-plugin/plugin.json`, 'utf8')).version;
const run = (command, env = { CLAUDE_PLUGIN_ROOT: ROOT }) => spawnSync('sh', [HOOK], {
  input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }),
  encoding: 'utf8', env: { PATH: process.env.PATH, ...env },
});
const path = (v, f = 'crek-batch-tabs.mjs') => `node "/home/u/.claude/plugins/cache/claudeholic-plugins/crek/${v}/assets/${f}" open --rows -`;

test('an older CREK\'s script is refused, with what to do', () => {
  const r = run(path('1.14.0'));
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  const why = out.hookSpecificOutput.permissionDecisionReason;
  assert.match(why, new RegExp(`now ${OWN.replace(/\./g, '\\.')}, but this command runs the scripts of CREK 1\\.14\\.0`));
  assert.match(why, /Load the skill you are following again with the Skill tool/);
  assert.ok(why.includes(ROOT), 'it names where the scripts are now');
});

test('this version, a newer one, no CREK path, or no plugin root: untouched', () => {
  for (const cmd of [path(OWN), path('99.0.0'), 'ls -la', 'node crek-window.mjs work', 'echo /crek/1.0.0/ in a URL']) {
    const r = run(cmd);
    assert.equal(r.status, 0, cmd);
    assert.equal(r.stdout, '', cmd);
  }
  assert.equal(run(path('1.14.0'), {}).stdout, '', 'outside a plugin: nothing');
});

test('hooks.json runs it on every Bash call, with a short timeout', () => {
  const h = JSON.parse(readFileSync(`${ROOT}/hooks/hooks.json`, 'utf8'));
  const [entry] = h.hooks.PreToolUse;
  assert.equal(entry.matcher, 'Bash');
  assert.match(entry.hooks[0].command, /hooks\/stale-scripts$/);
  assert.ok(entry.hooks[0].timeout <= 10);
});
