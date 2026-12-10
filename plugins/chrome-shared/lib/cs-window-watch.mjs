// SPDX-License-Identifier: GPL-3.0-only
/**
 * cs-window-watch (1.10.0) — every NEW window of the shared Chrome gets the experimental window
 * modules, whoever opened it and however: chrome-shared-window, a program's script (CREK's batch),
 * the MCP engine's new_page, a raw CDP Target.createTarget, a link that opens a window, or the
 * user's own Ctrl+N.
 *
 * It runs inside the download keeper (bin/chrome-download-keeper.mjs), the one resident process
 * that already holds a CDP connection to the browser with target discovery on: every new page
 * target (Target.targetCreated) is looked at once; a target in a window not seen before means a new
 * window. Windows open when the keeper connects are taken as seen — never moved.
 *
 *   - Desktop (experimental.window_desktop): every new window goes to the configured desktop. No
 *     session needed: the settings are the user file's, and for a window with a chrome-shared
 *     anchor, those of the directory the anchor names (the project file there counts, as it does for
 *     chrome-shared-window open). Moving a window already on its desktop does nothing, so the same
 *     move by chrome-shared-window open or the new_page hook does no harm.
 *   - Icon (experimental.window_icon): only a window with an anchor tab — the anchor says whose
 *     window it is: a session's (its name or directory, as for chrome-shared-window open) or a
 *     program's (the program's name, CREK). Drawn a few seconds later (iconDelayMs), when
 *     chrome-shared-window open — which draws it itself — has finished: then it costs one xprop.
 *     A window without an anchor keeps Chrome's own icon, unless a session's new_page opened it
 *     (the PostToolUse hook gives it the session's icon): the user's Ctrl+N window, or a window a
 *     script opened without chrome-shared, belongs to no session and to no program.
 *
 * With both modules off (the default) a new window costs one Browser.getWindowForTarget and one
 * read of the config. Never throws: errors go to the log.
 */
import { homedir } from 'node:os';
import { loadConfig } from './cs-config.mjs';
import { cdpDriver, parseAnchor, findWindow, tabNumber } from './cs-window.mjs';
import { applyWindowDesktop, windowDesktopSupport } from './cs-window-desktop.mjs';
import { applyWindowIcon, windowIconSupport, iconSettingsFor, sessionFromAnchor } from './cs-window-icon.mjs';

/** The effective settings for a window: the user file, plus the project file of the anchor's directory. null on errors. */
export function settingsFor(anchor, { env = process.env, home = homedir() } = {}) {
  const c = loadConfig({ cwd: anchor?.cwd || home, sessionCwd: null, env, home, plugin: null });
  return c.errors.length ? null : c.settings;
}

/** What the watcher does for one new window, from the settings and its anchor: {desktop, icon}. */
export function planWindow(settings, anchor, { deskSupported = true, iconSupported = true } = {}) {
  if (!settings) return { desktop: false, icon: false };
  const desk = settings.experimental.window_desktop;
  const icon = settings.experimental.window_icon;
  return {
    desktop: !!(desk.enabled && desk.desktop != null && deskSupported),
    icon: !!(icon.enabled && iconSupported && anchor),
  };
}

/**
 * The watcher. `windowOf(targetId)` answers over the caller's own connection (the keeper's);
 * `connectDriver()` opens a cs-window driver for the work on a new window (released after).
 * The rest is for the tests.
 */
export function createWindowWatch({ port, log = () => {}, windowOf, connectDriver = () => cdpDriver(port),
  settings = settingsFor, applyDesktop = applyWindowDesktop, applyIcon = applyWindowIcon,
  supported = () => ({ desk: windowDesktopSupport().supported, icon: windowIconSupport().supported }),
  delayMs = 300, iconDelayMs = 5000, timer = (fn, ms) => setTimeout(fn, ms).unref?.() } = {}) {
  const seen = new Set();
  let queue = Promise.resolve();
  const enqueue = (fn) => { queue = queue.then(fn).catch((err) => log(`window watch: ${err.message}`)); return queue; };
  const done = [];

  async function handle(targetId) {
    const windowId = await windowOf(targetId).catch(() => null);
    if (windowId == null || seen.has(windowId)) return null;
    seen.add(windowId);
    if (seen.size > 5000) for (const id of [...seen].slice(0, 1000)) seen.delete(id);
    const base = settings(null);
    const deskOn = !!base?.experimental.window_desktop.enabled;
    const iconOn = !!base?.experimental.window_icon.enabled;
    const d = await connectDriver();
    try {
      const targets = (await d.targets()).filter((t) => t.type === 'page');
      const inWindow = [];
      for (const t of targets) if ((await d.windowOf(t.target_id).catch(() => null)) === windowId) inWindow.push(t);
      const foreign = base?.anchors.foreign ?? [];
      const anchor = inWindow.map((t) => parseAnchor(t, { foreign })).find(Boolean) ?? null;
      // Neither module on in the user file, and no anchor whose project file might turn one on.
      if (!deskOn && !iconOn && !anchor?.cwd) return { windowId, anchor: anchor?.id ?? null, desktop: null, icon: null };
      const s = anchor?.cwd ? settings(anchor) : base;
      const sup = supported();
      const plan = planWindow(s, anchor, { deskSupported: sup.desk, iconSupported: sup.icon });
      const ids = new Set(inWindow.map((t) => t.target_id));
      const tabs = async () => (await d.targets()).filter((t) => ids.has(t.target_id)).map((t) => ({ tab: tabNumber(t.title), title: t.title }));
      const out = { windowId, anchor: anchor?.id ?? null, desktop: null, icon: null };
      if (plan.desktop) {
        out.desktop = await applyDesktop({ d, desk: s.experimental.window_desktop, tabs });
        const r = out.desktop;
        log(`window watch: new window ${windowId}${anchor ? ` (anchor ${anchor.id})` : ''}: ${r.applied ? (r.already ? `already on desktop ${r.desktop}` : `moved to desktop ${r.desktop}`) : 'not moved'}${r.warnings.length ? ` — ${r.warnings.join('; ')}` : ''}`);
      }
      if (plan.icon) {
        out.icon = 'scheduled';
        timer(() => enqueue(() => iconLater(anchor.id, s)), iconDelayMs);
      }
      done.push(out);
      return out;
    } finally {
      await d.release?.();
    }
  }

  async function iconLater(anchorId, s) {
    const d = await connectDriver();
    try {
      const w = await findWindow(d, anchorId, { foreign: s.anchors.foreign });
      if (!w) return null;
      const icon = iconSettingsFor(w.anchor, s.experimental.window_icon);
      const tabs = async () => {
        const all = (await d.targets()).filter((t) => t.type === 'page');
        const mine = [];
        for (const t of all) if ((await d.windowOf(t.target_id).catch(() => null)) === w.window_id) mine.push({ tab: tabNumber(t.title), title: t.title });
        return mine;
      };
      const r = await applyIcon({ d, port, key: anchorId, session: sessionFromAnchor(w.anchor), icon, tabs });
      log(`window watch: icon of ${anchorId}: ${r.applied ? `${r.lines.join(' / ')}${r.cached ? ' (already)' : ''}` : 'not set'}${r.warnings.length ? ` — ${r.warnings.join('; ')}` : ''}`);
      return r;
    } finally {
      await d.release?.();
    }
  }

  return {
    seen,
    done,
    /** The windows open now: never moved. */
    prime(windowIds) { for (const id of windowIds) if (id != null) seen.add(id); },
    /** Target.targetCreated: a page may be the first of a new window. */
    onTarget(info) {
      if (info?.type !== 'page' || !info.targetId) return;
      timer(() => enqueue(() => handle(info.targetId)), delayMs);
    },
    handle: (targetId) => enqueue(() => handle(targetId)),
    idle: () => queue,
  };
}
