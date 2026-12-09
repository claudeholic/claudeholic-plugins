// SPDX-License-Identifier: GPL-3.0-only
/**
 * cs-session — who is asking: the Claude Code session a chrome-shared script runs in.
 *
 * Claude Code sets, in every Bash tool subprocess (and hook), CLAUDE_CODE_SESSION_ID (the session's
 * UUID) and CLAUDE_PID (the PID of the `claude` process). Subagents started with the Agent tool
 * run inside the same process and see the same two values — so a script cannot tell the main
 * session from its subagents; the window anchor is handed out by the main session, not derived.
 *
 * The session's name (`/rename`, or the one Claude Code derives) and its working directory are
 * read from Claude Code's own state file ~/.claude/sessions/<CLAUDE_PID>.json. That file is not a
 * documented interface: when it is missing or changes shape, the name is null and the directory
 * falls back to the script's working directory.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function sessionsDir(env = process.env) {
  return env.CS_SESSIONS_DIR ?? join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'sessions');
}

/**
 * {id, pid, name, name_source, cwd} of the current session. `id` is null outside Claude Code.
 */
export function sessionInfo({ env = process.env, cwd = process.cwd(), dir = sessionsDir(env) } = {}) {
  const id = env.CLAUDE_CODE_SESSION_ID || null;
  const pid = env.CLAUDE_PID && /^\d+$/.test(env.CLAUDE_PID) ? Number(env.CLAUDE_PID) : null;
  let state = null;
  if (pid) {
    try { state = JSON.parse(readFileSync(join(dir, `${pid}.json`), 'utf8')); } catch { state = null; }
  }
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return {
    id,
    pid,
    name: str(state?.name),
    name_source: str(state?.nameSource),
    cwd: str(state?.cwd) ?? cwd,
  };
}

/** The short form of a session id used in anchor ids: its first 8 characters (letters, digits). */
export function shortSession(id) {
  const s = String(id ?? '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toLowerCase();
  return s || null;
}
